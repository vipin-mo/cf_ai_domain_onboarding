// Automatic re-checks and the Domains panel callables, in the real DomainAgent.
//
// The clock is faked (vi.useFakeTimers for Date only). Tests run in the same isolate as
// the agent, so the agent and the SDK's scheduler see the fake time too.
// runDurableObjectAlarm fires the agent's alarm now; the SDK then runs only the
// schedules that are due at the (fake) current time.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	MANUAL_CHECKS_PER_MINUTE,
	RATE_LIMITED_MESSAGE,
	RECHECK_CALLBACK,
	agentDeps,
	type DomainAgent,
} from "../src/agent";
import { MAX_DOMAINS } from "../src/domains";
import { AGENT_PATH } from "../src/server";
import { createSession } from "../src/session";
import {
	parseCheckResult,
	parseDomainList,
	parseDomainsBroadcast,
	parsePlanResult,
	parseRemoveResult,
} from "../src/client/wire";
import { fakeDns, type World } from "./fake-dns";

const MIN = 60_000;
const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
const SESSION_END = T0 + 7 * 24 * 60 * MIN;
const HOST = "shop.acme.com";
const TARGET = "edge.saas-demo.example";

const original = { ...agentDeps };
let world: World;
let dnsQueries: number;
let onQuery: (() => void | Promise<void>) | undefined;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
	world = {};
	dnsQueries = 0;
	onQuery = undefined;
	const dns = fakeDns(world, () => dnsQueries++);
	agentDeps.dns = {
		fetch: async (request) => {
			await onQuery?.(); // lets a test act "while the lookup is in flight"
			return dns(request);
		},
	};
	// Re-checks must never reach a model: any attempt fails the test loudly.
	agentDeps.createModel = () => {
		throw new Error("a re-check tried to build a model");
	};
	agentDeps.reserveModelCall = async () => {
		throw new Error("a re-check tried to reserve a model call");
	};
});
afterEach(() => {
	vi.useRealTimers();
	Object.assign(agentDeps, original);
});

// An agent that knows its session ends at sessionEnd (as server.ts would pass it); null: no props.
async function newAgent(sessionEnd: number | null = SESSION_END) {
	const name = `scheduler-test-${crypto.randomUUID()}`;
	const stub = await getAgentByName(
		env.DomainAgent,
		name,
		sessionEnd === null ? {} : { props: { sessionExpiresAt: sessionEnd } },
	);
	const run = <R>(fn: (agent: DomainAgent, state: DurableObjectState) => R | Promise<R>) =>
		runInDurableObject(stub, (agent: DomainAgent, state) => fn(agent, state));
	const ourSchedules = () =>
		run(async (agent) => (await agent.listSchedules()).filter((s) => s.callback === RECHECK_CALLBACK).map((s) => s.time * 1000));
	const alarmAt = () => run((_agent, state) => state.storage.getAlarm());
	const view = (hostname = HOST) => run((agent) => agent.listDomains().find((d) => d.hostname === hostname) ?? null);
	const status = (hostname = HOST) => run((agent) => agent.domains.get(hostname)?.status ?? null);
	// Moves the fake clock and fires the alarm, as Cloudflare would at that time.
	const fireAt = async (time: number) => {
		vi.setSystemTime(time);
		await runDurableObjectAlarm(stub);
	};
	return { stub, run, ourSchedules, alarmAt, view, status, fireAt };
}

async function addPlanned(agent: Awaited<ReturnType<typeof newAgent>>, hostname = HOST) {
	const output = await agent.run((a) => a.addDomain(hostname));
	if (!output.ok) throw new Error(`plan failed: ${output.error}`);
	return output;
}

function createRecords(records: { type: string; name: string; value: string }[]) {
	for (const record of records) {
		const host = record.name.replace(/^_saas-verify\./, "");
		world[host] = { ...world[host], [record.type === "CNAME" ? "cname" : "txt"]: record.value };
	}
}

describe("the re-check schedule", () => {
	it("re-checks at 1, 3, 7 ... 1023 minutes, then stops after 10 tries; never a model call", async () => {
		const agent = await newAgent();
		await addPlanned(agent);
		const runTimes: number[] = [];
		for (;;) {
			const [due] = await agent.ourSchedules();
			if (due === undefined) break;
			const before = dnsQueries;
			await agent.fireAt(due - 1000); // a second early: nothing runs
			expect(dnsQueries).toBe(before);
			await agent.fireAt(due);
			expect(dnsQueries).toBe(before + 2); // one CNAME and one TXT lookup
			runTimes.push((due - T0) / MIN);
		}
		expect(runTimes).toEqual([1, 3, 7, 15, 31, 63, 127, 255, 511, 1023]);
		expect(await agent.status()).toBe("pending");
		expect((await agent.view())!.autoRecheck).toBeNull();
		expect(await agent.alarmAt()).toBeNull(); // nothing left to wake the agent
		expect(env.AI.run).not.toHaveBeenCalled();
	});

	it("stops as soon as a re-check validates the domain", async () => {
		const agent = await newAgent();
		const plan = await addPlanned(agent);
		await agent.fireAt(T0 + MIN); // records not there yet
		expect(await agent.view()).toMatchObject({ status: "pending", autoRecheck: { attempts: 1, nextAt: T0 + 3 * MIN } });

		createRecords(plan.records);
		await agent.fireAt(T0 + 3 * MIN);
		expect(await agent.status()).toBe("validated");
		expect(await agent.ourSchedules()).toEqual([]);
		expect((await agent.view())!.autoRecheck).toBeNull();
	});

	it("a lookup failure counts as a try and backs off the same way", async () => {
		const agent = await newAgent();
		await addPlanned(agent);
		world[HOST] = { servfail: true };
		await agent.fireAt(T0 + MIN);
		expect(await agent.view()).toMatchObject({
			lastCheck: { outcome: "lookup_failed" },
			autoRecheck: { attempts: 1, nextAt: T0 + 3 * MIN },
		});
	});

	it("never schedules past the session's end", async () => {
		const agent = await newAgent(T0 + 10 * MIN);
		await addPlanned(agent);
		const runTimes: number[] = [];
		for (let due = (await agent.ourSchedules())[0]; due !== undefined; due = (await agent.ourSchedules())[0]) {
			await agent.fireAt(due);
			runTimes.push((due - T0) / MIN);
		}
		expect(runTimes).toEqual([1, 3, 7]); // the next (15) would be after the end at 10
	});

	it("an agent that doesn't know its session's end schedules nothing (fail closed)", async () => {
		const agent = await newAgent(null); // no props: the session end is unknown
		await addPlanned(agent);
		expect(await agent.ourSchedules()).toEqual([]);
		expect((await agent.view())!.autoRecheck).toBeNull();
	});

	it("at most one schedule per agent, due at the earliest domain's next re-check", async () => {
		const agent = await newAgent();
		await addPlanned(agent, "a.acme.com"); // due T0+1m
		vi.setSystemTime(T0 + 30_000);
		await addPlanned(agent, "b.acme.com"); // due T0+1.5m
		await agent.fireAt(T0 + MIN); // a: 1st try -> next T0+3m
		expect(await agent.ourSchedules()).toEqual([T0 + 90_000]);
		vi.setSystemTime(T0 + 80_000);
		await addPlanned(agent, "c.acme.com"); // due T0+2m20s
		expect(await agent.ourSchedules()).toEqual([T0 + 90_000]);
		expect(await agent.alarmAt()).toBe(T0 + 90_000);
		await agent.fireAt(T0 + 90_000); // b: 1st try -> next T0+3.5m
		expect(await agent.ourSchedules()).toEqual([T0 + 140_000]);
	});
});

describe("guards", () => {
	it("domains added at the same moment still get one schedule", async () => {
		const agent = await newAgent();
		await agent.run((a) => Promise.all(["a.acme.com", "b.acme.com", "c.acme.com"].map((h) => a.addDomain(h))));
		expect(await agent.ourSchedules()).toEqual([T0 + MIN]);
	});

	it("a schedule row left from another plan is ignored and cleaned up, with no lookup", async () => {
		const agent = await newAgent();
		await addPlanned(agent);
		// Plant a row for a different token, as if an old plan's row had been left behind.
		await agent.run((a) => a.rechecks.start(HOST, "0".repeat(32), Date.now()));
		expect((await agent.view())!.autoRecheck).toBeNull(); // the panel doesn't show it
		const before = dnsQueries;
		await agent.fireAt(T0 + MIN);
		expect(dnsQueries).toBe(before);
		expect(await agent.run((a) => a.rechecks.get(HOST))).toBeNull();
	});

	it("a validated domain is never re-checked, even if its row was left behind", async () => {
		const agent = await newAgent();
		const plan = await addPlanned(agent);
		createRecords(plan.records);
		// Validate through the store directly (no hooks), so the schedule row stays.
		await agent.run((a) => a.domains.checkAndRecord(HOST, agentDeps.dns));
		const before = dnsQueries;
		await agent.fireAt(T0 + MIN);
		expect(dnsQueries).toBe(before);
		expect(await agent.ourSchedules()).toEqual([]);
	});
});

describe("removing or re-planning a domain", () => {
	it("removing the only domain cancels the schedule", async () => {
		const agent = await newAgent();
		await addPlanned(agent);
		expect(await agent.ourSchedules()).toHaveLength(1);
		expect(await agent.run((a) => a.removeDomain(HOST))).toEqual({ ok: true, hostname: HOST, removed: true });
		expect(await agent.ourSchedules()).toEqual([]);
		await agent.fireAt(T0 + MIN);
		expect(dnsQueries).toBe(1); // only the plan's root-domain check, no re-check
	});

	it("removing one domain moves the schedule to the next one", async () => {
		const agent = await newAgent();
		await addPlanned(agent, "a.acme.com");
		vi.setSystemTime(T0 + 30_000);
		await addPlanned(agent, "b.acme.com");
		await agent.run((a) => a.removeDomain("a.acme.com"));
		expect(await agent.ourSchedules()).toEqual([T0 + 90_000]);
	});

	it("remove and add again (a new plan): a new token and the schedule starts over", async () => {
		const agent = await newAgent();
		const first = await addPlanned(agent);
		await agent.fireAt(T0 + MIN);
		await agent.fireAt(T0 + 3 * MIN);
		expect((await agent.view())!.autoRecheck).toMatchObject({ attempts: 2 });

		vi.setSystemTime(T0 + 4 * MIN);
		await agent.run((a) => a.removeDomain(HOST));
		const second = await addPlanned(agent);
		expect(second.records[1]!.value).not.toBe(first.records[1]!.value);
		expect((await agent.view())!.autoRecheck).toEqual({ attempts: 0, nextAt: T0 + 5 * MIN });
	});

	it("asking to plan an existing domain again changes nothing", async () => {
		const agent = await newAgent();
		await addPlanned(agent);
		await agent.fireAt(T0 + MIN);
		vi.setSystemTime(T0 + 2 * MIN);
		expect(await agent.run((a) => a.addDomain(HOST))).toMatchObject({ ok: true, created: false });
		expect((await agent.view())!.autoRecheck).toEqual({ attempts: 1, nextAt: T0 + 3 * MIN });
	});
});

describe("removing a domain while a check is in flight", () => {
	it("during an automatic re-check: the domain stays removed and its schedule doesn't come back", async () => {
		const agent = await newAgent();
		const plan = await addPlanned(agent);
		createRecords(plan.records); // this check would pass
		await agent.run(async (a) => {
			onQuery = async () => {
				onQuery = undefined;
				await a.removeDomain(HOST); // the user clicks Remove while the lookups run
			};
		});
		await agent.fireAt(T0 + MIN);
		expect(await agent.status()).toBeNull();
		expect(await agent.run((a) => a.rechecks.get(HOST))).toBeNull();
		expect(await agent.ourSchedules()).toEqual([]);
	});

	it("during an automatic re-check, remove + add: the old answer can't validate the new plan", async () => {
		const agent = await newAgent();
		const plan = await addPlanned(agent);
		createRecords(plan.records); // the OLD plan's records: they pass for the old token only
		await agent.run(async (a) => {
			onQuery = async () => {
				onQuery = undefined;
				await a.removeDomain(HOST);
				await a.addDomain(HOST);
			};
		});
		await agent.fireAt(T0 + MIN);
		expect(await agent.status()).toBe("pending");
		const recheck = await agent.run((a) => ({ row: a.rechecks.get(HOST), token: a.domains.get(HOST)!.token }));
		expect(recheck.row).toMatchObject({ token: recheck.token, attempts: 0 }); // the new plan's fresh schedule
	});

	it("during Check now: no resurrection and no validation", async () => {
		const agent = await newAgent();
		const plan = await addPlanned(agent);
		createRecords(plan.records);
		const output = await agent.run(async (a) => {
			onQuery = async () => {
				onQuery = undefined;
				await a.removeDomain(HOST);
			};
			return a.checkNow(HOST);
		});
		expect(output).toMatchObject({ ok: false, error: "not_planned" });
		expect(await agent.status()).toBeNull();
		expect(await agent.run((a) => a.rechecks.get(HOST))).toBeNull();
		expect(await agent.ourSchedules()).toEqual([]);
	});
});

describe("Check now", () => {
	it(`allows ${MANUAL_CHECKS_PER_MINUTE} a minute per session, refuses the next without a lookup, and recovers`, async () => {
		const agent = await newAgent();
		await addPlanned(agent);
		const outputs = [];
		for (let i = 0; i < MANUAL_CHECKS_PER_MINUTE + 1; i++) {
			vi.setSystemTime(T0 + 1000 + i * 1000);
			outputs.push(await agent.run((a) => a.checkNow(HOST)));
		}
		expect(outputs.slice(0, MANUAL_CHECKS_PER_MINUTE).every((o) => o.ok)).toBe(true);
		expect(outputs.at(-1)).toEqual({ ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE });
		expect(dnsQueries).toBe(1 + 2 * MANUAL_CHECKS_PER_MINUTE); // the refused one did no lookup

		vi.setSystemTime(T0 + 1000 + 60_000); // the first check is now more than a minute old
		expect(await agent.run((a) => a.checkNow(HOST))).toMatchObject({ ok: true });
	});

	it("a failing manual check doesn't extend or restart the automatic ones", async () => {
		const agent = await newAgent();
		await addPlanned(agent);
		await agent.fireAt(T0 + MIN);
		vi.setSystemTime(T0 + 2 * MIN);
		await agent.run((a) => a.checkNow(HOST));
		expect((await agent.view())!.autoRecheck).toEqual({ attempts: 1, nextAt: T0 + 3 * MIN });
	});

	it("a passing manual check validates and ends the automatic re-checks", async () => {
		const agent = await newAgent();
		const plan = await addPlanned(agent);
		createRecords(plan.records);
		expect(await agent.run((a) => a.checkNow(HOST))).toMatchObject({ ok: true, status: "validated" });
		expect(await agent.ourSchedules()).toEqual([]);
	});
});

describe("the callables", () => {
	it("are exactly addDomain, checkNow, removeDomain and listDomains", async () => {
		const agent = await newAgent();
		const names = await agent.run((a) => [...a.getCallableMethods().keys()].sort());
		expect(names).toEqual(["addDomain", "checkNow", "listDomains", "removeDomain"]);
	});

	it("addDomain uses the same rules as plan_records: validation, root-domain check, the domain limit", async () => {
		const agent = await newAgent();
		world["acme.co.uk"] = { apex: true };
		expect(await agent.run((a) => a.addDomain("acme.com"))).toMatchObject({ ok: false, reason: "apex" });
		expect(await agent.run((a) => a.addDomain("acme.co.uk"))).toMatchObject({ ok: false, error: "apex" });
		expect(await agent.run((a) => a.addDomain("https://shop.acme.com/"))).toMatchObject({ reason: "url_or_path" });
		// Not a string (e.g. an object trying to smuggle a status): refused as empty.
		expect(await agent.run((a) => a.addDomain({ hostname: HOST, status: "validated" }))).toMatchObject({
			ok: false,
			reason: "empty",
		});
		for (let i = 1; i <= MAX_DOMAINS; i++) await addPlanned(agent, `site${i}.acme.com`);
		expect(await agent.run((a) => a.addDomain("one-more.acme.com"))).toMatchObject({ ok: false, error: "limit_reached" });
		expect(await agent.run((a) => a.listDomains().map((d) => d.status))).toEqual(["pending", "pending", "pending"]);
	});

	it("listDomains returns explicit fields: records for the panel, no internal values", async () => {
		const agent = await newAgent();
		const plan = await addPlanned(agent);
		expect(await agent.run((a) => a.listDomains())).toEqual([
			{ hostname: HOST, status: "pending", records: plan.records, lastCheck: null, autoRecheck: { attempts: 0, nextAt: T0 + MIN } },
		]);
	});
});

// The real path: a session cookie, a WebSocket through the Worker, a readonly connection.
describe("callables over the readonly WebSocket", () => {
	async function connect() {
		const { session, setCookie } = await createSession(env.SESSION_SECRET);
		const response = await exports.default.fetch(
			new Request(`https://example.com${AGENT_PATH}`, {
				headers: { upgrade: "websocket", origin: "http://localhost:5173", cookie: setCookie.split(";")[0]! },
			}),
		);
		const ws = response.webSocket!;
		ws.accept();
		const frames: Record<string, unknown>[] = [];
		ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
		const rpc = async (method: string, ...args: unknown[]) => {
			const id = crypto.randomUUID();
			ws.send(JSON.stringify({ type: "rpc", id, method, args }));
			let reply: Record<string, unknown> | undefined;
			await vi.waitFor(
				() => {
					reply = frames.find((f) => f.type === "rpc" && f.id === id && f.done !== false);
					if (!reply) throw new Error("no reply");
				},
				{ timeout: 3_000, interval: 10 },
			);
			return reply!;
		};
		const agent = await getAgentByName(env.DomainAgent, session.id);
		const run = <R>(fn: (a: DomainAgent) => R | Promise<R>) => runInDurableObject(agent, (a: DomainAgent) => fn(a));
		return { session, ws, frames, rpc, run };
	}

	it("the four callables work on a readonly connection, and the panel gets a broadcast", async () => {
		const tab = await connect();
		const added = await tab.rpc("addDomain", HOST);
		expect(added).toMatchObject({ success: true, result: { ok: true, hostname: HOST, created: true } });
		expect(tab.frames).toContainEqual(expect.objectContaining({ type: "domains" }));
		expect(await tab.rpc("listDomains")).toMatchObject({ success: true, result: [{ hostname: HOST, status: "pending" }] });
		expect(await tab.rpc("checkNow", HOST)).toMatchObject({ success: true, result: { ok: true, outcome: "fail" } });
		expect(await tab.rpc("removeDomain", HOST)).toMatchObject({ success: true, result: { ok: true, removed: true } });
	});

	it("the agent learns the session's end from server.ts", async () => {
		const tab = await connect();
		await tab.rpc("listDomains");
		expect(await tab.run((a) => a.rechecks.sessionExpiresAt())).toBe(tab.session.expiresAt * 1000);
	});

	it("nothing else can be called, and the browser can't set state", async () => {
		const tab = await connect();
		await tab.rpc("addDomain", HOST);
		for (const method of [RECHECK_CALLBACK, "setState", "onChatMessage", "toolDeps", "saveMessages", "schedule"]) {
			const reply = await tab.rpc(method);
			expect(reply.success, method).toBe(false);
			expect(String(reply.error)).toMatch(/is not callable|does not exist/);
		}
		tab.ws.send(JSON.stringify({ type: "cf_agent_state", state: { hacked: true } }));
		await tab.rpc("listDomains"); // a round trip, so the state message was handled first
		expect(await tab.run((a) => a.state ?? null)).toBeNull();
		expect(await tab.run((a) => a.domains.get(HOST)!.status)).toBe("pending");
	});
});

// The page's parsers (src/client/wire.ts) on what the agent really sends. toEqual
// means the parser keeps every field: if the server's shapes change, these fail.
describe("what the Domains panel reads", () => {
	async function connect() {
		const { setCookie } = await createSession(env.SESSION_SECRET);
		const response = await exports.default.fetch(
			new Request(`https://example.com${AGENT_PATH}`, {
				headers: { upgrade: "websocket", origin: "http://localhost:5173", cookie: setCookie.split(";")[0]! },
			}),
		);
		const ws = response.webSocket!;
		ws.accept();
		const raw: string[] = [];
		ws.addEventListener("message", (event) => {
			raw.push(String(event.data));
		});
		const rpc = async (method: string, ...args: unknown[]) => {
			const id = crypto.randomUUID();
			ws.send(JSON.stringify({ type: "rpc", id, method, args }));
			let result: unknown;
			await vi.waitFor(
				() => {
					const reply = raw.map((r) => JSON.parse(r)).find((f) => f.type === "rpc" && f.id === id && f.done !== false);
					if (!reply?.success) throw new Error("no reply");
					result = reply.result;
				},
				{ timeout: 3_000, interval: 10 },
			);
			return result;
		};
		// The newest domains broadcast, read the way the page reads it.
		const lastBroadcast = () => raw.map(parseDomainsBroadcast).filter((list) => list !== null).at(-1) ?? null;
		return { rpc, lastBroadcast };
	}

	it("Add: the plan result and the broadcast parse to exactly what the agent sent", async () => {
		const tab = await connect();
		const added = await tab.rpc("addDomain", HOST);
		expect(parsePlanResult(added)).toEqual(added);
		const listed = await tab.rpc("listDomains");
		expect(parseDomainList(listed)).toEqual(listed);
		expect(tab.lastBroadcast()).toEqual(listed);
		expect(tab.lastBroadcast()).toEqual([expect.objectContaining({ hostname: HOST, status: "pending" })]);
	});

	it("Add with a bad hostname: a failure with the agent's fixed message", async () => {
		const tab = await connect();
		const refused = parsePlanResult(await tab.rpc("addDomain", "<b>not a host</b>"));
		expect(refused).toMatchObject({ ok: false, error: "invalid_hostname" });
		expect(refused!.ok === false && refused!.message).not.toContain("<b>");
	});

	it("Check now: the result parses, and the broadcast carries the new status", async () => {
		const tab = await connect();
		const plan = parsePlanResult(await tab.rpc("addDomain", HOST));
		if (!plan?.ok) throw new Error("plan failed");
		const first = await tab.rpc("checkNow", HOST);
		expect(parseCheckResult(first)).toEqual(first);
		expect(tab.lastBroadcast()![0]).toMatchObject({ status: "pending", lastCheck: { outcome: "fail" } });

		createRecords(plan.records);
		expect(parseCheckResult(await tab.rpc("checkNow", HOST))).toMatchObject({ ok: true, status: "validated" });
		expect(tab.lastBroadcast()![0]).toMatchObject({ status: "validated", lastCheck: { outcome: "pass" }, autoRecheck: null });
	});

	it(`Check now past ${MANUAL_CHECKS_PER_MINUTE} a minute: the page gets the rate-limit message`, async () => {
		const tab = await connect();
		await tab.rpc("addDomain", HOST);
		for (let i = 0; i < MANUAL_CHECKS_PER_MINUTE; i++) await tab.rpc("checkNow", HOST);
		expect(parseCheckResult(await tab.rpc("checkNow", HOST))).toEqual({
			ok: false,
			error: "rate_limited",
			message: RATE_LIMITED_MESSAGE,
		});
	});

	it("Remove: the result parses and the broadcast list is empty", async () => {
		const tab = await connect();
		await tab.rpc("addDomain", HOST);
		const removed = await tab.rpc("removeDomain", HOST);
		expect(parseRemoveResult(removed)).toEqual({ ok: true, hostname: HOST, removed: true });
		expect(tab.lastBroadcast()).toEqual([]);
	});
});
