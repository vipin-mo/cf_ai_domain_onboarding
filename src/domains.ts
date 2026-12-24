// The domain store: one row per planned hostname, in the agent's own SQLite database.
//
// The status rule. Status changes only in recordCheckResult, and only from a result that is:
//   1. genuine: created by checkDns (isCheckResult), not built or copied elsewhere;
//   2. for this hostname;
//   3. for this domain's current plan: same token and CNAME target as stored now;
//   4. not older than the last recorded check.
// The new status depends only on the result's outcome:
//   pass          -> validated
//   fail          -> pending, even if it was validated (the resolver answered and the
//                    records are now missing or wrong, so "validated" would be stale)
//   lookup_failed -> unchanged (we learned nothing about the records)
//
// No other method writes status: planning inserts a row whose status comes from the
// table default ('pending'). A table CHECK constraint allows only 'pending' and 'validated'.

import {
	MAX_VERIFIABLE_HOSTNAME_LENGTH,
	checkDns,
	generateVerificationToken,
	isCheckResult,
	normalizeDnsName,
	type CheckResult,
	type DnsOptions,
	type RecordOutcome,
} from "./dns";
import { isValidCnameTarget, validateHostname } from "./hostname";

export const MAX_DOMAINS = 3; // per session (one agent = one session)

export type DomainStatus = "pending" | "validated";
export type CheckOutcome = CheckResult["outcome"];

export interface DomainRecord {
	readonly hostname: string;
	readonly cnameTarget: string;
	readonly token: string;
	readonly status: DomainStatus;
	readonly createdAt: number; // ms
	readonly validatedAt: number | null; // when the current validated period started
	readonly lastCheck: {
		readonly at: number;
		readonly outcome: CheckOutcome;
		readonly cname: RecordOutcome;
		readonly txt: RecordOutcome;
	} | null;
}

export type PlanResult =
	| { ok: true; domain: DomainRecord; created: boolean }
	| { ok: false; reason: "limit_reached" | "too_long_to_verify" };

export type RejectReason =
	| "not_genuine"
	| "wrong_hostname"
	| "unknown_domain"
	| "plan_changed"
	| "older_than_last_check";

export type RecordResult =
	| { recorded: true; domain: DomainRecord; previousStatus: DomainStatus }
	| { recorded: false; reason: RejectReason };

type DomainRow = {
	hostname: string;
	cname_target: string;
	token: string;
	status: string;
	created_at: number;
	validated_at: number | null;
	last_checked_at: number | null;
	last_outcome: string | null;
	last_cname: string | null;
	last_txt: string | null;
};

export class DomainStore {
	readonly #sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.#sql = sql;
		// IF NOT EXISTS: safe on every start; existing rows are kept.
		sql.exec(`CREATE TABLE IF NOT EXISTS domains (
			hostname        TEXT PRIMARY KEY,
			cname_target    TEXT NOT NULL,
			token           TEXT NOT NULL,
			status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'validated')),
			created_at      INTEGER NOT NULL,
			validated_at    INTEGER,
			last_checked_at INTEGER,
			last_outcome    TEXT CHECK (last_outcome IN ('pass', 'fail', 'lookup_failed')),
			last_cname      TEXT,
			last_txt        TEXT
		)`);
	}

	// Plans the records for a hostname, or returns the existing plan unchanged
	// (same token AND same stored target, even if a different target is passed now),
	// so asking twice never invalidates records the user already added.
	plan(hostname: string, cnameTarget: string, now: number = Date.now()): PlanResult {
		requireCanonical(hostname);
		// The target may be written DNS-style (trailing dot, any case); after that it must
		// be a valid DNS name. Two labels are allowed here (a CNAME may point to an apex).
		const target = normalizeDnsName(cnameTarget);
		if (!isValidCnameTarget(target)) throw new TypeError("Invalid CNAME target");
		if (hostname.length > MAX_VERIFIABLE_HOSTNAME_LENGTH) return { ok: false, reason: "too_long_to_verify" };

		const existing = this.get(hostname);
		if (existing) return { ok: true, domain: existing, created: false };
		const { count } = this.#sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM domains").one();
		if (count >= MAX_DOMAINS) return { ok: false, reason: "limit_reached" };

		this.#sql.exec(
			"INSERT INTO domains (hostname, cname_target, token, created_at) VALUES (?, ?, ?, ?)",
			hostname,
			target,
			generateVerificationToken(),
			now,
		);
		return { ok: true, domain: this.get(hostname)!, created: true };
	}

	get(hostname: string): DomainRecord | null {
		const rows = this.#sql.exec<DomainRow>("SELECT * FROM domains WHERE hostname = ?", hostname).toArray();
		return rows[0] ? toRecord(rows[0]) : null;
	}

	list(): DomainRecord[] {
		return this.#sql
			.exec<DomainRow>("SELECT * FROM domains ORDER BY created_at, hostname")
			.toArray()
			.map(toRecord);
	}

	// True if a domain was removed.
	remove(hostname: string): boolean {
		return this.#sql.exec("DELETE FROM domains WHERE hostname = ?", hostname).rowsWritten > 0;
	}

	// The only place status is written. Takes `unknown` on purpose: anything that isn't
	// a genuine CheckResult is rejected at runtime, whatever its TypeScript type claimed.
	// The read and the write below are synchronous, so nothing can run in between.
	recordCheckResult(hostname: string, result: unknown): RecordResult {
		if (!isCheckResult(result)) return { recorded: false, reason: "not_genuine" };
		if (result.hostname !== hostname) return { recorded: false, reason: "wrong_hostname" };
		const current = this.get(hostname);
		if (!current) return { recorded: false, reason: "unknown_domain" };
		// The token is shown to the user and isn't a secret, so a plain comparison is fine.
		if (result.token !== current.token || result.cnameTarget !== current.cnameTarget) {
			return { recorded: false, reason: "plan_changed" };
		}
		if (current.lastCheck && result.checkedAt < current.lastCheck.at) {
			return { recorded: false, reason: "older_than_last_check" };
		}

		const status = nextStatus(current.status, result.outcome);
		const validatedAt =
			status !== "validated" ? null : current.status === "validated" ? current.validatedAt : result.checkedAt;
		this.#sql.exec(
			`UPDATE domains SET status = ?, validated_at = ?, last_checked_at = ?,
			 last_outcome = ?, last_cname = ?, last_txt = ? WHERE hostname = ?`,
			status,
			validatedAt,
			result.checkedAt,
			result.outcome,
			result.cname.outcome,
			result.txt.outcome,
			hostname,
		);
		return { recorded: true, domain: this.get(hostname)!, previousStatus: current.status };
	}

	// Checks a planned domain with its own stored token and target, then records the
	// result. If the plan changes while the lookups are running, the result is rejected
	// as plan_changed (recordCheckResult compares again after the await).
	async checkAndRecord(hostname: string, options: DnsOptions = {}): Promise<RecordResult> {
		const domain = this.get(hostname);
		if (!domain) return { recorded: false, reason: "unknown_domain" };
		const result = await checkDns(
			domain.hostname,
			{ cnameTarget: domain.cnameTarget, token: domain.token },
			options,
		);
		return this.recordCheckResult(hostname, result);
	}
}

function nextStatus(current: DomainStatus, outcome: CheckOutcome): DomainStatus {
	if (outcome === "pass") return "validated";
	if (outcome === "fail") return "pending";
	return current; // lookup_failed
}

function requireCanonical(hostname: string): void {
	const result = validateHostname(hostname);
	if (!result.ok || result.hostname !== hostname) {
		throw new TypeError("The domain store needs a validated, canonical hostname");
	}
}

function toRecord(row: DomainRow): DomainRecord {
	return {
		hostname: row.hostname,
		cnameTarget: row.cname_target,
		token: row.token,
		status: row.status as DomainStatus,
		createdAt: row.created_at,
		validatedAt: row.validated_at,
		lastCheck:
			row.last_checked_at === null
				? null
				: {
						at: row.last_checked_at,
						outcome: row.last_outcome as CheckOutcome,
						cname: row.last_cname as RecordOutcome,
						txt: row.last_txt as RecordOutcome,
					},
	};
}
