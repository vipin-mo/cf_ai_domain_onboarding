// The global daily cap on model calls (UsageLimiter Durable Object, real SQLite).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { UsageLimiter, parseDailyCap, reserveModelCall } from "../src/usage";

// A fresh limiter (own counter) per test, so tests don't share counts with "global".
function freshLimiter() {
	return env.UsageLimiter.get(env.UsageLimiter.idFromName(`usage-test-${crypto.randomUUID()}`));
}

const DEC_23 = Date.UTC(2026, 11, 23, 12, 0, 0);
const DEC_24 = Date.UTC(2026, 11, 24, 0, 0, 1);

describe("UsageLimiter.reserve", () => {
	it("allows exactly `cap` calls a day, then refuses", async () => {
		const limiter = freshLimiter();
		const answers = [];
		for (let i = 0; i < 4; i++) answers.push(await limiter.reserve(3, DEC_23));
		expect(answers).toEqual([true, true, true, false]);
	});

	it("a cap of 0 refuses the first call", async () => {
		expect(await freshLimiter().reserve(0, DEC_23)).toBe(false);
	});

	it("refused calls are not counted", async () => {
		const limiter = freshLimiter();
		await limiter.reserve(1, DEC_23);
		await limiter.reserve(1, DEC_23); // refused
		const rows = await runInDurableObject(limiter, (_instance: UsageLimiter, state) =>
			state.storage.sql.exec("SELECT day, count FROM model_calls").toArray(),
		);
		expect(rows).toEqual([{ day: "2026-12-23", count: 1 }]);
	});

	it("starts again at 0 on the next UTC day and drops older days", async () => {
		const limiter = freshLimiter();
		await limiter.reserve(1, DEC_23);
		expect(await limiter.reserve(1, DEC_23)).toBe(false);
		expect(await limiter.reserve(1, DEC_24)).toBe(true);
		const rows = await runInDurableObject(limiter, (_instance: UsageLimiter, state) =>
			state.storage.sql.exec("SELECT day, count FROM model_calls").toArray(),
		);
		expect(rows).toEqual([{ day: "2026-12-24", count: 1 }]);
	});

	it("concurrent reservations never go over the cap", async () => {
		const limiter = freshLimiter();
		const answers = await Promise.all(Array.from({ length: 20 }, () => limiter.reserve(5, DEC_23)));
		expect(answers.filter(Boolean)).toHaveLength(5);
	});
});

describe("parseDailyCap", () => {
	it("reads a whole number", () => {
		expect(parseDailyCap("300")).toBe(300);
		expect(parseDailyCap("0")).toBe(0);
	});

	it.each([undefined, "", " 300", "300 ", "-1", "1.5", "1e3", "abc", "12345678", 300])(
		"fails closed (0 calls) for %j",
		(value) => {
			expect(parseDailyCap(value)).toBe(0);
		},
	);
});

describe("reserveModelCall", () => {
	it("uses DAILY_MODEL_CALL_CAP from wrangler.jsonc (300)", async () => {
		expect(env.DAILY_MODEL_CALL_CAP).toBe("300");
		expect(await reserveModelCall(env)).toBe(true);
	});

	it("refuses every call when the variable is missing or not a number", async () => {
		expect(await reserveModelCall({ ...env, DAILY_MODEL_CALL_CAP: "" } as unknown as Env)).toBe(false);
		expect(await reserveModelCall({ ...env, DAILY_MODEL_CALL_CAP: "lots" } as unknown as Env)).toBe(false);
	});
});
