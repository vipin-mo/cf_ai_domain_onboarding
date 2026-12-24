// The global daily cap on model calls, counted in one Durable Object.
//
// One instance (named "global") holds a counter per UTC day. reserve() is called
// before EVERY model call (each step of a turn is a call). It counts the call and
// says yes, or says no once the day's cap is reached. A reserved slot stays used
// even if the call then fails: the cap limits attempts, which is what costs money.
import { DurableObject } from "cloudflare:workers";

export class UsageLimiter extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS model_calls (day TEXT PRIMARY KEY, count INTEGER NOT NULL)",
		);
	}

	// Synchronous SQL inside one Durable Object: two reservations can't interleave,
	// so the cap can't be overshot by concurrent requests.
	reserve(cap: number, now: number = Date.now()): boolean {
		const day = new Date(now).toISOString().slice(0, 10); // UTC, e.g. 2026-12-23
		const sql = this.ctx.storage.sql;
		const row = sql.exec<{ count: number }>("SELECT count FROM model_calls WHERE day = ?", day).toArray()[0];
		if ((row?.count ?? 0) >= cap) return false;
		sql.exec(
			"INSERT INTO model_calls (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1",
			day,
		);
		sql.exec("DELETE FROM model_calls WHERE day < ?", day); // keep only today
		return true;
	}
}

// DAILY_MODEL_CALL_CAP must be a whole number ("300" in wrangler.jsonc). Anything
// else (missing, empty, "abc", "-1", "1.5") means 0: fail closed, no model calls.
export function parseDailyCap(value: unknown): number {
	return typeof value === "string" && /^\d{1,7}$/.test(value) ? Number(value) : 0;
}

// Reserves one model call in the global counter.
export function reserveModelCall(env: Env): Promise<boolean> {
	const limiter = env.UsageLimiter.get(env.UsageLimiter.idFromName("global"));
	return limiter.reserve(parseDailyCap(env.DAILY_MODEL_CALL_CAP));
}
