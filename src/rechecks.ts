// Automatic re-checks of planned domains: when they run, and where their state lives.
//
// A newly planned domain is re-checked 1, 2, 4, 8 ... 512 minutes after each previous
// try (each try that doesn't validate doubles the wait). Re-checks stop when:
//   - the domain is validated, or removed (re-planning means remove + add, which resets them);
//   - MAX_ATTEMPTS tries have been made (the 10th is about 17 hours after planning);
//   - the next try would be later than MAX_DURATION_MS after planning (24 hours);
//   - the next try would be at or after the session's end (the agent and its data
//     belong to one 7-day session; nobody can reach it afterwards).
// Re-checks are DNS lookups only: no model calls.
//
// The state is one row per domain in the agent's SQLite. Every row carries the token it
// was created for, so a re-check that finishes after the domain was removed or re-planned
// can't touch the new plan's row.

export const FIRST_DELAY_MS = 60_000; // 1 minute
export const MAX_ATTEMPTS = 10;
export const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

export interface Recheck {
	hostname: string;
	token: string; // the plan this schedule belongs to
	attempts: number; // automatic tries made so far
	startedAt: number; // when the domain was planned (ms)
	nextAt: number; // when the next try is due (ms, whole seconds)
}

// When the next automatic try is due after `attempts` tries, the last one at `lastAt`;
// or null if re-checks should stop. Pure, so it can be tested with any clock.
export function nextRecheckAt(
	attempts: number,
	startedAt: number,
	lastAt: number,
	sessionExpiresAt: number | null,
): number | null {
	if (attempts >= MAX_ATTEMPTS) return null;
	// Rounded up to a whole second: the SDK schedules with second precision, and an
	// alarm that fires a few milliseconds before nextAt would find nothing due.
	const at = Math.ceil((lastAt + FIRST_DELAY_MS * 2 ** attempts) / 1000) * 1000;
	if (at > startedAt + MAX_DURATION_MS) return null;
	// Unknown session end: fail closed, no automatic re-checks.
	if (sessionExpiresAt === null || at >= sessionExpiresAt) return null;
	return at;
}

export class RecheckStore {
	constructor(private readonly sql: SqlStorage) {
		sql.exec(`CREATE TABLE IF NOT EXISTS rechecks (
			hostname TEXT PRIMARY KEY,
			token TEXT NOT NULL,
			attempts INTEGER NOT NULL,
			started_at INTEGER NOT NULL,
			next_at INTEGER NOT NULL
		)`);
		sql.exec("CREATE TABLE IF NOT EXISTS session_info (id INTEGER PRIMARY KEY CHECK (id = 1), expires_at INTEGER NOT NULL)");
	}

	// The session's end (ms). Set once: an agent belongs to exactly one session, whose
	// fixed expiry comes from the verified cookie (server.ts passes it on).
	rememberSessionExpiry(expiresAt: number): void {
		if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return;
		this.sql.exec("INSERT OR IGNORE INTO session_info (id, expires_at) VALUES (1, ?)", expiresAt);
	}

	sessionExpiresAt(): number | null {
		const row = this.sql.exec<{ expires_at: number }>("SELECT expires_at FROM session_info").toArray()[0];
		return row?.expires_at ?? null;
	}

	// Starts (or restarts) re-checks for a freshly planned domain. Returns false if
	// there's no time left for even one try (then no row is kept).
	start(hostname: string, token: string, now: number): boolean {
		const nextAt = nextRecheckAt(0, now, now, this.sessionExpiresAt());
		if (nextAt === null) {
			this.delete(hostname);
			return false;
		}
		this.sql.exec(
			`INSERT INTO rechecks (hostname, token, attempts, started_at, next_at) VALUES (?, ?, 0, ?, ?)
			 ON CONFLICT(hostname) DO UPDATE SET token = excluded.token, attempts = 0,
			   started_at = excluded.started_at, next_at = excluded.next_at`,
			hostname,
			token,
			now,
			nextAt,
		);
		return true;
	}

	get(hostname: string): Recheck | null {
		const row = this.sql
			.exec<{ hostname: string; token: string; attempts: number; started_at: number; next_at: number }>(
				"SELECT * FROM rechecks WHERE hostname = ?",
				hostname,
			)
			.toArray()[0];
		return row
			? { hostname: row.hostname, token: row.token, attempts: row.attempts, startedAt: row.started_at, nextAt: row.next_at }
			: null;
	}

	due(now: number): Recheck[] {
		return this.sql
			.exec<{ hostname: string }>("SELECT hostname FROM rechecks WHERE next_at <= ? ORDER BY next_at, hostname", now)
			.toArray()
			.map((row) => this.get(row.hostname)!);
	}

	earliest(): number | null {
		const row = this.sql.exec<{ next_at: number | null }>("SELECT MIN(next_at) AS next_at FROM rechecks").toArray()[0];
		return row?.next_at ?? null;
	}

	// Records an automatic try that didn't validate. Only touches the row if it still
	// belongs to the same plan (token); returns the next due time, or null if re-checks stop.
	recordAttempt(hostname: string, token: string, now: number): number | null {
		const current = this.get(hostname);
		if (!current || current.token !== token) return null;
		const attempts = current.attempts + 1;
		const nextAt = nextRecheckAt(attempts, current.startedAt, now, this.sessionExpiresAt());
		if (nextAt === null) {
			this.sql.exec("DELETE FROM rechecks WHERE hostname = ? AND token = ?", hostname, token);
			return null;
		}
		this.sql.exec(
			"UPDATE rechecks SET attempts = ?, next_at = ? WHERE hostname = ? AND token = ?",
			attempts,
			nextAt,
			hostname,
			token,
		);
		return nextAt;
	}

	// Stops re-checks for one plan (validated) or for a hostname whatever its plan (removed).
	stop(hostname: string, token?: string): void {
		if (token === undefined) this.delete(hostname);
		else this.sql.exec("DELETE FROM rechecks WHERE hostname = ? AND token = ?", hostname, token);
	}

	private delete(hostname: string): void {
		this.sql.exec("DELETE FROM rechecks WHERE hostname = ?", hostname);
	}
}
