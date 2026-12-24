// The re-check schedule rule (pure) and its storage (real SQLite in a Durable Object).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { FIRST_DELAY_MS, MAX_ATTEMPTS, MAX_DURATION_MS, RecheckStore, nextRecheckAt } from "../src/rechecks";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
const WEEK_LATER = T0 + 7 * 24 * HOUR;

describe("nextRecheckAt", () => {
	it("doubles the wait after each try: 1, 2, 4 ... 512 minutes, then stops after 10 tries", () => {
		const offsets: number[] = [];
		let attempts = 0;
		let lastAt = T0;
		for (;;) {
			const next = nextRecheckAt(attempts, T0, lastAt, WEEK_LATER);
			if (next === null) break;
			offsets.push((next - T0) / MIN);
			attempts++;
			lastAt = next; // each try runs exactly when due
		}
		expect(offsets).toEqual([1, 3, 7, 15, 31, 63, 127, 255, 511, 1023]);
		expect(attempts).toBe(MAX_ATTEMPTS);
		expect(1023 * MIN).toBeLessThan(MAX_DURATION_MS); // the 10th try is about 17 hours in
	});

	it("stops after MAX_ATTEMPTS tries even if time is left", () => {
		// With doubling waits the 24-hour cap would also stop an 11th try (it would land
		// about 34 hours in); here the time window is wide open to test the count on its own.
		expect(nextRecheckAt(MAX_ATTEMPTS - 1, T0, T0, WEEK_LATER)).not.toBeNull();
		expect(nextRecheckAt(MAX_ATTEMPTS, T0, T0, WEEK_LATER)).toBeNull();
	});

	it("never schedules more than 24 hours after planning", () => {
		// Tries ran late (the agent was busy): the next one would land after the 24-hour mark.
		expect(nextRecheckAt(5, T0, T0 + 23 * HOUR + 30 * MIN, WEEK_LATER)).toBeNull();
		// Exactly at the 24-hour mark is still allowed.
		expect(nextRecheckAt(0, T0, T0 + MAX_DURATION_MS - FIRST_DELAY_MS, WEEK_LATER)).toBe(T0 + MAX_DURATION_MS);
	});

	it("never schedules at or after the session's end", () => {
		expect(nextRecheckAt(0, T0, T0, T0 + MIN)).toBeNull(); // would be exactly at the end
		expect(nextRecheckAt(0, T0, T0, T0 + MIN + 1)).toBe(T0 + MIN);
		expect(nextRecheckAt(3, T0, T0 + 7 * MIN, T0 + 10 * MIN)).toBeNull(); // +15 min > end
	});

	it("unknown session end: no re-checks at all (fail closed)", () => {
		expect(nextRecheckAt(0, T0, T0, null)).toBeNull();
	});

	it("rounds up to a whole second (the SDK schedules in seconds)", () => {
		expect(nextRecheckAt(0, T0 + 1, T0 + 1, WEEK_LATER)).toBe(T0 + MIN + 1000);
	});
});

// A RecheckStore on a fresh Durable Object database.
function withStore<R>(fn: (store: RecheckStore, sql: SqlStorage) => R | Promise<R>): Promise<R> {
	const stub = env.DomainAgent.get(env.DomainAgent.idFromName(`rechecks-test-${crypto.randomUUID()}`));
	return runInDurableObject(stub, (_agent, state) => fn(new RecheckStore(state.storage.sql), state.storage.sql));
}

describe("RecheckStore", () => {
	it("stores the session's end once; later or invalid values are ignored", async () => {
		await withStore((store) => {
			expect(store.sessionExpiresAt()).toBeNull();
			store.rememberSessionExpiry(Number.NaN);
			store.rememberSessionExpiry(-5);
			expect(store.sessionExpiresAt()).toBeNull();
			store.rememberSessionExpiry(WEEK_LATER);
			store.rememberSessionExpiry(WEEK_LATER + 99 * HOUR);
			expect(store.sessionExpiresAt()).toBe(WEEK_LATER);
		});
	});

	it("start: first try 1 minute after planning; nothing stored without a known session end", async () => {
		await withStore((store) => {
			expect(store.start("a.acme.com", "tok-a", T0)).toBe(false);
			expect(store.get("a.acme.com")).toBeNull();
			store.rememberSessionExpiry(WEEK_LATER);
			expect(store.start("a.acme.com", "tok-a", T0)).toBe(true);
			expect(store.get("a.acme.com")).toEqual({
				hostname: "a.acme.com",
				token: "tok-a",
				attempts: 0,
				startedAt: T0,
				nextAt: T0 + MIN,
			});
		});
	});

	it("starting again (re-plan) resets the attempts, the start time and the token", async () => {
		await withStore((store) => {
			store.rememberSessionExpiry(WEEK_LATER);
			store.start("a.acme.com", "old", T0);
			store.recordAttempt("a.acme.com", "old", T0 + MIN);
			store.start("a.acme.com", "new", T0 + 5 * MIN);
			expect(store.get("a.acme.com")).toMatchObject({ token: "new", attempts: 0, startedAt: T0 + 5 * MIN, nextAt: T0 + 6 * MIN });
		});
	});

	it("recordAttempt only touches the row of the same plan, and never brings a stopped one back", async () => {
		await withStore((store) => {
			store.rememberSessionExpiry(WEEK_LATER);
			store.start("a.acme.com", "new", T0);
			expect(store.recordAttempt("a.acme.com", "old", T0 + MIN)).toBeNull(); // an old plan's try
			expect(store.get("a.acme.com")).toMatchObject({ token: "new", attempts: 0 });

			store.stop("a.acme.com");
			expect(store.recordAttempt("a.acme.com", "new", T0 + MIN)).toBeNull();
			expect(store.get("a.acme.com")).toBeNull();
		});
	});

	it("stop with a token only stops that plan", async () => {
		await withStore((store) => {
			store.rememberSessionExpiry(WEEK_LATER);
			store.start("a.acme.com", "new", T0);
			store.stop("a.acme.com", "old");
			expect(store.get("a.acme.com")).not.toBeNull();
			store.stop("a.acme.com", "new");
			expect(store.get("a.acme.com")).toBeNull();
		});
	});

	it("the 10th try that doesn't validate removes the row", async () => {
		await withStore((store) => {
			store.rememberSessionExpiry(WEEK_LATER);
			store.start("a.acme.com", "t", T0);
			let next: number | null = T0 + MIN;
			for (let i = 1; i <= MAX_ATTEMPTS; i++) next = store.recordAttempt("a.acme.com", "t", next!);
			expect(next).toBeNull();
			expect(store.get("a.acme.com")).toBeNull();
		});
	});

	it("due and earliest", async () => {
		await withStore((store) => {
			store.rememberSessionExpiry(WEEK_LATER);
			store.start("b.acme.com", "tb", T0 + 2 * MIN); // due T0+3m
			store.start("a.acme.com", "ta", T0); // due T0+1m
			expect(store.earliest()).toBe(T0 + MIN);
			expect(store.due(T0 + MIN - 1)).toEqual([]);
			expect(store.due(T0 + 3 * MIN).map((r) => r.hostname)).toEqual(["a.acme.com", "b.acme.com"]);
		});
	});
});
