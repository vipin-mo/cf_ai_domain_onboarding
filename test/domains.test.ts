// Domain store tests, run inside a real DomainAgent Durable Object (real SQLite).
// Genuine check results come from the real checkDns with a fake DNS.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkDns, type CheckResult, type DohFetch } from "../src/dns";
import { DomainStore, MAX_DOMAINS, type DomainRecord, type DomainStatus } from "../src/domains";

const TARGET = "edge.saas-demo.example";
const A = "shop.acme.com";
const B = "www.beta.example";

// A fresh Durable Object (own SQLite database) per call unless a name is given.
function agentStub(name: string = crypto.randomUUID()) {
	return env.DomainAgent.get(env.DomainAgent.idFromName(`domains-test-${name}`));
}
function withStore<R>(fn: (store: DomainStore, sql: SqlStorage) => R | Promise<R>, name?: string): Promise<R> {
	return runInDurableObject(agentStub(name), (_instance, state) => fn(new DomainStore(state.storage.sql), state.storage.sql));
}

// A fake DNS: for each hostname, an optional CNAME value, an optional TXT value at
// _saas-verify.<hostname>, or SERVFAIL. Unknown names exist but have no records.
type World = Record<string, { cname?: string; txt?: string; servfail?: boolean }>;
function fakeDns(world: World, onQuery?: () => void): DohFetch {
	return async (request) => {
		onQuery?.();
		const url = new URL(request.url);
		const name = url.searchParams.get("name")!;
		const type = url.searchParams.get("type")!;
		const entry = world[name.replace(/^_saas-verify\./, "")];
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), { headers: { "content-type": "application/dns-json" } });
		if (entry?.servfail) return json({ Status: 2 });
		const data =
			type === "CNAME" && entry?.cname
				? `${entry.cname}.`
				: type === "TXT" && name.startsWith("_saas-verify.") && entry?.txt
					? `"${entry.txt}"`
					: null;
		if (data === null) return json({ Status: 0 });
		return json({ Status: 0, Answer: [{ name, type: type === "CNAME" ? 5 : 16, TTL: 60, data }] });
	};
}
// The records the user was told to create, all present.
const correctRecords = (d: DomainRecord): World => ({
	[d.hostname]: { cname: d.cnameTarget, txt: `saas-verify=${d.token}` },
});

// Genuine results of each outcome for a planned domain (checked with its own values).
function checkWith(d: DomainRecord, world: World, at: number): Promise<CheckResult> {
	return checkDns(d.hostname, { cnameTarget: d.cnameTarget, token: d.token }, { fetch: fakeDns(world), now: () => at });
}
const resultFor = {
	pass: (d: DomainRecord, at = 1_000) => checkWith(d, correctRecords(d), at),
	fail: (d: DomainRecord, at = 1_000) => checkWith(d, {}, at),
	lookup_failed: (d: DomainRecord, at = 1_000) => checkWith(d, { [d.hostname]: { servfail: true } }, at),
};

function planned(store: DomainStore, hostname = A, now = 100): DomainRecord {
	const result = store.plan(hostname, TARGET, now);
	if (!result.ok) throw new Error(`plan failed: ${result.reason}`);
	return result.domain;
}

describe("plan", () => {
	it("creates a pending domain with a random token and the normalized target", async () => {
		await withStore((store) => {
			const result = store.plan(A, "Edge.Saas-Demo.Example.", 100);
			expect(result).toMatchObject({ ok: true, created: true });
			if (!result.ok) return;
			expect(result.domain).toEqual({
				hostname: A,
				cnameTarget: TARGET,
				token: expect.stringMatching(/^[0-9a-f]{32}$/),
				status: "pending",
				createdAt: 100,
				validatedAt: null,
				lastCheck: null,
			});
		});
	});

	it("returns the existing plan unchanged when asked again (same token)", async () => {
		await withStore((store) => {
			const first = planned(store);
			const again = store.plan(A, TARGET, 999);
			expect(again).toEqual({ ok: true, domain: first, created: false });
		});
	});

	it("gives each domain its own token", async () => {
		await withStore((store) => {
			expect(planned(store, A).token).not.toBe(planned(store, B).token);
		});
	});

	it(`allows at most ${MAX_DOMAINS} domains per session`, async () => {
		await withStore((store) => {
			for (const host of ["a.acme.com", "b.acme.com", "c.acme.com"]) planned(store, host);
			expect(store.plan("d.acme.com", TARGET)).toEqual({ ok: false, reason: "limit_reached" });
			expect(store.plan("a.acme.com", TARGET)).toMatchObject({ ok: true, created: false }); // existing still fine
			expect(store.remove("a.acme.com")).toBe(true);
			expect(store.plan("d.acme.com", TARGET)).toMatchObject({ ok: true, created: true });
		});
	});

	it("refuses hostnames too long for _saas-verify.<hostname> (over 240 characters)", async () => {
		const at240 = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(48)}`;
		await withStore((store) => {
			expect(store.plan(at240, TARGET)).toMatchObject({ ok: true });
			expect(store.plan(`${at240}d`, TARGET)).toEqual({ ok: false, reason: "too_long_to_verify" });
		});
	});

	it.each(["Shop.Acme.com", "shop.acme.com.", "bücher.example.com", "acme.com", ""])(
		"throws for a hostname that wasn't validated first: %j",
		async (hostname) => {
			await withStore((store) => {
				expect(() => store.plan(hostname, TARGET)).toThrow(TypeError);
				expect(store.list()).toEqual([]);
			});
		},
	);

	it("accepts a two-label (apex) CNAME target: a CNAME may point to an apex", async () => {
		await withStore((store) => {
			expect(store.plan(A, "saas-demo.example")).toMatchObject({
				ok: true,
				domain: { cnameTarget: "saas-demo.example" },
			});
		});
	});

	it.each([
		"not a hostname",
		"",
		"localhost", // one label
		"edge.saas-demo.example..", // only one trailing dot is normalized away
		"192.0.2.1", // an IP address
		"-edge.saas-demo.example",
		"bücher.example", // config must be punycode
	])("throws for an invalid CNAME target: %j", async (target) => {
		await withStore((store) => {
			expect(() => store.plan(A, target)).toThrow(TypeError);
			expect(store.list()).toEqual([]);
		});
	});

	it("re-planning with a different target keeps the stored target and token", async () => {
		await withStore(async (store) => {
			const first = planned(store); // target: edge.saas-demo.example
			const again = store.plan(A, "edge2.saas-demo.example", 999);
			expect(again).toEqual({ ok: true, domain: first, created: false });
			expect(store.get(A)).toEqual(first);

			// Checks keep using what the user was told: the stored target validates...
			const result = await store.checkAndRecord(A, { fetch: fakeDns(correctRecords(first)) });
			expect(result).toMatchObject({ recorded: true, domain: { cnameTarget: TARGET, status: "validated" } });
			// ...and records pointing at the new target are a mismatch, not a pass.
			const moved = { [A]: { cname: "edge2.saas-demo.example", txt: `saas-verify=${first.token}` } };
			const later = await store.checkAndRecord(A, { fetch: fakeDns(moved), now: () => Date.now() + 1 });
			expect(later).toMatchObject({ recorded: true, domain: { status: "pending", lastCheck: { cname: "mismatch" } } });
		});
	});
});

describe("get, list, remove", () => {
	it("lists domains in the order they were planned", async () => {
		await withStore((store) => {
			planned(store, B, 100);
			planned(store, A, 200);
			expect(store.list().map((d) => d.hostname)).toEqual([B, A]);
			expect(store.get("other.acme.com")).toBeNull();
		});
	});

	it("removes a domain, and says whether there was one", async () => {
		await withStore((store) => {
			planned(store);
			expect(store.remove(A)).toBe(true);
			expect(store.remove(A)).toBe(false);
			expect(store.get(A)).toBeNull();
		});
	});

	it("keeps data across restarts (a new store on the same database)", async () => {
		const name = crypto.randomUUID();
		const token = await withStore((store) => planned(store).token, name);
		const again = await withStore((store) => store.get(A), name);
		expect(again).toMatchObject({ hostname: A, token, status: "pending" });
	});
});

describe("status rule: what each outcome does", () => {
	it.each<[DomainStatus, "pass" | "fail" | "lookup_failed", DomainStatus]>([
		["pending", "pass", "validated"],
		["pending", "fail", "pending"],
		["pending", "lookup_failed", "pending"],
		["validated", "pass", "validated"],
		["validated", "fail", "pending"], // records gone or wrong now: no longer validated
		["validated", "lookup_failed", "validated"], // a failed lookup proves nothing either way
	])("%s + %s -> %s", async (start, outcome, expected) => {
		await withStore(async (store) => {
			const domain = planned(store);
			if (start === "validated") {
				expect(store.recordCheckResult(A, await resultFor.pass(domain, 1_000))).toMatchObject({ recorded: true });
			}
			const result = await resultFor[outcome](domain, 2_000);
			const recorded = store.recordCheckResult(A, result);
			expect(recorded).toMatchObject({ recorded: true, previousStatus: start });
			const after = store.get(A)!;
			expect(after.status).toBe(expected);
			expect(after.lastCheck).toEqual({
				at: 2_000,
				outcome,
				cname: result.cname.outcome,
				txt: result.txt.outcome,
			});
			// validatedAt: when the current validated period began; cleared when it ends.
			const expectedValidatedAt = expected === "pending" ? null : start === "validated" ? 1_000 : 2_000;
			expect(after.validatedAt).toBe(expectedValidatedAt);
		});
	});

	it("a new plan starts pending, and only a passing check validates it", async () => {
		await withStore(async (store) => {
			const domain = planned(store);
			expect(domain.status).toBe("pending");
			store.recordCheckResult(A, await resultFor.fail(domain));
			expect(store.get(A)!.status).toBe("pending");
			store.recordCheckResult(A, await resultFor.pass(domain, 2_000));
			expect(store.get(A)!.status).toBe("validated");
		});
	});
});

describe("recordCheckResult rejects results that don't belong", () => {
	it.each<[string, (real: CheckResult) => unknown]>([
		["a spread copy of a real pass", (real) => ({ ...real })],
		["a JSON round trip", (real) => JSON.parse(JSON.stringify(real))],
		["a structured clone", (real) => structuredClone(real)],
		["a hand-built pass", (real) => ({ ...JSON.parse(JSON.stringify(real)), outcome: "pass" })],
		["a string", () => "pass"],
		["null", () => null],
	])("not genuine: %s", async (_label, forge) => {
		await withStore(async (store) => {
			const domain = planned(store);
			const real = await resultFor.pass(domain);
			expect(store.recordCheckResult(A, forge(real))).toEqual({ recorded: false, reason: "not_genuine" });
			expect(store.get(A)).toEqual(domain); // nothing changed
		});
	});

	it("a genuine pass for another hostname can't update this domain", async () => {
		await withStore(async (store) => {
			const a = planned(store, A);
			const b = planned(store, B);
			const passForB = await resultFor.pass(b);
			expect(store.recordCheckResult(A, passForB)).toEqual({ recorded: false, reason: "wrong_hostname" });
			expect(store.get(A)).toEqual(a);
			expect(store.recordCheckResult(B, passForB)).toMatchObject({ recorded: true }); // fine for B itself
		});
	});

	it("a result for a domain that isn't planned is rejected", async () => {
		await withStore(async (store) => {
			const elsewhere = await withStore((other) => planned(other, A)); // planned in another agent
			const result = await resultFor.pass(elsewhere);
			expect(store.recordCheckResult(A, result)).toEqual({ recorded: false, reason: "unknown_domain" });
			expect(store.list()).toEqual([]);
		});
	});

	it("after remove and re-plan (new token), an older pass can't validate", async () => {
		await withStore(async (store) => {
			const oldPlan = planned(store);
			const oldPass = await resultFor.pass(oldPlan, 1_000);
			store.remove(A);
			const newPlan = planned(store);
			expect(newPlan.token).not.toBe(oldPlan.token);

			expect(store.recordCheckResult(A, oldPass)).toEqual({ recorded: false, reason: "plan_changed" });
			expect(store.get(A)).toEqual(newPlan);
			expect(store.recordCheckResult(A, await resultFor.pass(newPlan, 2_000))).toMatchObject({ recorded: true });
			expect(store.get(A)!.status).toBe("validated");
		});
	});

	it("a pass checked against a different CNAME target is rejected", async () => {
		await withStore(async (store) => {
			const domain = planned(store);
			const other = "edge.other-saas.example";
			const result = await checkDns(
				A,
				{ cnameTarget: other, token: domain.token },
				{ fetch: fakeDns({ [A]: { cname: other, txt: `saas-verify=${domain.token}` } }) },
			);
			expect(result.outcome).toBe("pass");
			expect(store.recordCheckResult(A, result)).toEqual({ recorded: false, reason: "plan_changed" });
			expect(store.get(A)!.status).toBe("pending");
		});
	});

	it("a result older than the last recorded check is rejected; same time is accepted", async () => {
		await withStore(async (store) => {
			const domain = planned(store);
			store.recordCheckResult(A, await resultFor.fail(domain, 2_000));
			const olderPass = await resultFor.pass(domain, 1_999);
			expect(store.recordCheckResult(A, olderPass)).toEqual({ recorded: false, reason: "older_than_last_check" });
			expect(store.get(A)!.status).toBe("pending");
			expect(store.recordCheckResult(A, await resultFor.pass(domain, 2_000))).toMatchObject({ recorded: true });
		});
	});
});

describe("checkAndRecord", () => {
	it("checks with the domain's own stored token and target", async () => {
		await withStore(async (store) => {
			const domain = planned(store);
			const result = await store.checkAndRecord(A, { fetch: fakeDns(correctRecords(domain)) });
			expect(result).toMatchObject({ recorded: true, domain: { status: "validated" } });
		});
	});

	it("a TXT record with another domain's token doesn't validate", async () => {
		await withStore(async (store) => {
			planned(store, A);
			const b = planned(store, B);
			const world = { [A]: { cname: TARGET, txt: `saas-verify=${b.token}` } };
			const result = await store.checkAndRecord(A, { fetch: fakeDns(world) });
			expect(result).toMatchObject({ recorded: true, domain: { status: "pending", lastCheck: { txt: "mismatch" } } });
		});
	});

	it("if the plan changes while the lookups run, the result is rejected", async () => {
		await withStore(async (store) => {
			const oldPlan = planned(store);
			let replanned: DomainRecord | null = null;
			// The DNS answers with the OLD token's records, and meanwhile the user removes
			// and re-adds the domain (new token), as another request could during the await.
			const fetch = fakeDns(correctRecords(oldPlan), () => {
				if (replanned) return;
				store.remove(A);
				replanned = planned(store);
			});
			const result = await store.checkAndRecord(A, { fetch });
			expect(result).toEqual({ recorded: false, reason: "plan_changed" });
			expect(store.get(A)).toEqual(replanned);
			expect(store.get(A)!.status).toBe("pending");
		});
	});

	it("an unknown hostname is rejected without any lookup", async () => {
		await withStore(async (store) => {
			let queries = 0;
			const result = await store.checkAndRecord(A, { fetch: fakeDns({}, () => queries++) });
			expect(result).toEqual({ recorded: false, reason: "unknown_domain" });
			expect(queries).toBe(0);
		});
	});
});

describe("nothing else can write status", () => {
	it("the store has no other public methods (a new one must update this test)", () => {
		expect(Object.getOwnPropertyNames(DomainStore.prototype).sort()).toEqual(
			["checkAndRecord", "constructor", "get", "list", "plan", "recordCheckResult", "remove"].sort(),
		);
	});

	it("the database itself only allows 'pending' and 'validated'", async () => {
		await withStore((store, sql) => {
			planned(store);
			expect(() => sql.exec("UPDATE domains SET status = 'approved' WHERE hostname = ?", A)).toThrow(/CHECK/);
			expect(store.get(A)!.status).toBe("pending");
		});
	});

	it("returned records are copies: changing one doesn't change the store", async () => {
		await withStore((store) => {
			const domain = planned(store) as { status: string };
			domain.status = "validated";
			expect(store.get(A)!.status).toBe("pending");
		});
	});
});
