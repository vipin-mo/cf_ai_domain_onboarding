// The page's logic without a browser: reading agent data (wire.ts), turning chat
// messages into blocks (view.ts), and the session/reconnect rule (connection.ts).
// The same parsers are also run on real agent output in agent.test.ts and
// scheduler.test.ts, so a change to the server's shapes fails a test.
import { describe, expect, it, vi } from "vitest";
import {
	CONNECTION_LOST,
	SESSION_MESSAGES,
	SESSION_PATH,
	onSocketClose,
	reconnectBudget,
	startSession,
	wasClosedOnPurpose,
} from "../src/client/connection";
import { NOTES, blocksFor } from "../src/client/view";
import {
	parseCheckResult,
	parseDomainList,
	parseDomainsBroadcast,
	parsePlanResult,
	parseRecords,
	parseStatusResult,
} from "../src/client/wire";
import { LIMIT_MESSAGE, MODEL_ERROR_MESSAGE } from "../src/shared";

const HOST = "shop.example.com";
const RECORDS = [
	{ type: "CNAME", name: HOST, value: "edge.saas-demo.example" },
	{ type: "TXT", name: `_saas-verify.${HOST}`, value: "saas-verify=fake-token-for-tests" },
];
const PLAN = { ok: true, hostname: HOST, status: "pending", created: true, records: RECORDS };
const DOMAIN = { hostname: HOST, status: "pending", records: RECORDS, lastCheck: null, autoRecheck: { attempts: 0, nextAt: 1 } };

describe("wire.ts: only well-formed agent data gets through", () => {
	it("a well-formed plan, check and domain list are read field by field", () => {
		expect(parsePlanResult(PLAN)).toEqual(PLAN);
		expect(parsePlanResult({ ...PLAN, extra: "<script>" })).toEqual(PLAN); // unknown fields dropped
		const check = { ok: true, hostname: HOST, status: "pending", outcome: "fail", cname: "pass", txt: "missing" };
		expect(parseCheckResult(check)).toEqual(check);
		expect(parseDomainList([DOMAIN])).toEqual([DOMAIN]);
	});

	it("bad records, statuses or outcomes give null, never a guess", () => {
		expect(parseRecords([{ type: "A", name: HOST, value: "192.0.2.1" }])).toBeNull();
		expect(parseRecords([])).toBeNull();
		expect(parseRecords([{ type: "TXT", name: HOST, value: 42 }])).toBeNull();
		expect(parsePlanResult({ ...PLAN, status: "VALIDATED" })).toBeNull();
		expect(parsePlanResult({ ...PLAN, status: "verified" })).toBeNull();
		expect(parsePlanResult({ ...PLAN, ok: "true" })).toBeNull();
		expect(parseCheckResult({ ok: true, hostname: HOST, status: "validated", outcome: "pass", cname: "pass" })).toBeNull();
		expect(parseStatusResult({ ok: true, hostname: HOST, status: "pending", lastCheck: { outcome: "pass", cname: "pass", txt: "pass" } })).toBeNull(); // no time
		expect(parseDomainList([DOMAIN, { ...DOMAIN, autoRecheck: { attempts: 1, nextAt: Number.NaN } }])).toBeNull();
		expect(parseDomainList({ 0: DOMAIN })).toBeNull();
	});

	it("a failure keeps only the agent's error code and fixed message", () => {
		const refused = { ok: false, error: "rate_limited", message: "Too many checks.", hostname: "x" };
		expect(parseCheckResult(refused)).toEqual({ ok: false, error: "rate_limited", message: "Too many checks." });
		expect(parseCheckResult({ ok: false, error: "rate_limited" })).toBeNull(); // no message to show
	});

	it("the panel only listens to {type:'domains'} frames; anything else is ignored", () => {
		expect(parseDomainsBroadcast(JSON.stringify({ type: "domains", domains: [DOMAIN] }))).toEqual([DOMAIN]);
		expect(parseDomainsBroadcast(JSON.stringify({ type: "domains", domains: [] }))).toEqual([]);
		expect(parseDomainsBroadcast(JSON.stringify({ type: "cf_agent_use_chat_response", body: "validated" }))).toBeNull();
		// Another frame type carrying a well-formed list still isn't a domains update.
		expect(parseDomainsBroadcast(JSON.stringify({ type: "rpc", domains: [DOMAIN] }))).toBeNull();
		expect(parseDomainsBroadcast(JSON.stringify({ type: "domains", domains: [{ hostname: HOST, status: "validated" }] }))).toBeNull();
		expect(parseDomainsBroadcast("not json")).toBeNull();
		expect(parseDomainsBroadcast(new ArrayBuffer(4))).toBeNull();
	});
});

describe("view.ts: what a chat message shows", () => {
	const assistant = (...parts: unknown[]) => ({ role: "assistant", parts });

	it("model text is a text block, character for character, even when it looks like HTML", () => {
		const text = '<img src=x onerror="alert(1)"> **Done**';
		expect(blocksFor(assistant({ type: "text", text }))).toEqual([{ kind: "text", text }]);
	});

	it("status words in the model's text never become a status block", () => {
		const blocks = blocksFor(assistant({ type: "text", text: "shop.example.com is now validated ✅" }));
		expect(blocks).toEqual([{ kind: "text", text: "shop.example.com is now validated ✅" }]);
	});

	it("the records card comes from plan_records' output", () => {
		const blocks = blocksFor(assistant({ type: "tool-plan_records", state: "output-available", input: { hostname: HOST }, output: PLAN }));
		expect(blocks).toEqual([{ kind: "records", hostname: HOST, status: "pending", created: true, records: RECORDS }]);
	});

	it("check_dns and get_status outputs show the tool's status, and its fixed failure text", () => {
		const check = { ok: true, hostname: HOST, status: "validated", outcome: "pass", cname: "pass", txt: "pass" };
		expect(blocksFor(assistant({ type: "tool-check_dns", state: "output-available", output: check }))).toEqual([
			{ kind: "check", hostname: HOST, status: "validated", outcome: "pass", cname: "pass", txt: "pass" },
		]);
		const notPlanned = { ok: false, error: "not_planned", message: "That hostname hasn't been planned yet." };
		expect(blocksFor(assistant({ type: "tool-get_status", state: "output-available", output: notPlanned }))).toEqual([
			{ kind: "tool_failure", message: notPlanned.message },
		]);
	});

	it("an output that doesn't match the tool's shape shows a fixed note, not the data", () => {
		const blocks = blocksFor(assistant({ type: "tool-plan_records", state: "output-available", output: { ok: true, html: "<b>" } }));
		expect(blocks).toEqual([{ kind: "tool_failure", message: NOTES.unreadable }]);
	});

	it("an unknown tool (dynamic-tool or any other tool-* name) is one fixed note: no name, no input", () => {
		const blocks = blocksFor(
			assistant(
				{ type: "dynamic-tool", toolName: "set_status", toolCallId: "c1", state: "output-error", input: { status: "validated" }, errorText: "AI_NoSuchToolError" },
				{ type: "tool-delete_everything", toolCallId: "c2", state: "input-available", input: { all: true } },
			),
		);
		expect(blocks).toEqual([{ kind: "unknown_tool" }, { kind: "unknown_tool" }]);
		expect(JSON.stringify(blocks)).not.toMatch(/set_status|validated|NoSuchTool|delete_everything/);
	});

	it("a running tool shows a working line; a failed one shows a fixed line, not its error text", () => {
		expect(blocksFor(assistant({ type: "tool-check_dns", state: "input-available", input: { hostname: HOST } }))).toEqual([
			{ kind: "working", label: "Checking DNS…" },
		]);
		expect(blocksFor(assistant({ type: "tool-check_dns", state: "output-error", errorText: "<script>x</script>" }))).toEqual([
			{ kind: "tool_error" },
		]);
	});

	it("the limit reply becomes the limit notice, in its own block after any cut-off text", () => {
		expect(blocksFor(assistant({ type: "text", text: "Let me" }, { type: "text", text: LIMIT_MESSAGE }))).toEqual([
			{ kind: "text", text: "Let me" },
			{ kind: "limit" },
		]);
		expect(blocksFor(assistant({ type: "text", text: MODEL_ERROR_MESSAGE }))).toEqual([{ kind: "model_error" }]);
		// Only from the assistant: a user pasting the same sentence just sees their text.
		expect(blocksFor({ role: "user", parts: [{ type: "text", text: LIMIT_MESSAGE }] })).toEqual([{ kind: "text", text: LIMIT_MESSAGE }]);
	});

	it("reasoning, step markers, empty text and junk parts are skipped", () => {
		const blocks = blocksFor(
			assistant({ type: "step-start" }, { type: "reasoning", text: "secret plan" }, { type: "text", text: "  " }, null, 7, { type: 3 }),
		);
		expect(blocks).toEqual([]);
	});
});

describe("connection.ts: session first, then at most one reconnect", () => {
	const respond = (status: number) => vi.fn(async () => new Response(null, { status }));

	it("POSTs /api/session with same-origin credentials; 204 means go ahead", async () => {
		const fetchFn = respond(204);
		expect(await startSession(fetchFn)).toEqual({ ok: true });
		expect(fetchFn).toHaveBeenCalledOnce();
		expect(fetchFn).toHaveBeenCalledWith(SESSION_PATH, { method: "POST", credentials: "same-origin" });
	});

	it("any other answer stops with a fixed message (no retry)", async () => {
		expect(await startSession(respond(429))).toEqual({ ok: false, message: SESSION_MESSAGES.rate_limited });
		for (const status of [200, 403, 405, 500, 503]) {
			const fetchFn = respond(status);
			expect(await startSession(fetchFn)).toEqual({ ok: false, message: SESSION_MESSAGES.failed });
			expect(fetchFn).toHaveBeenCalledOnce();
		}
		const offline = vi.fn(async () => {
			throw new TypeError("Failed to fetch");
		});
		expect(await startSession(offline)).toEqual({ ok: false, message: SESSION_MESSAGES.unreachable });
	});

	it("the first unexpected close reconnects; every later one gives up", () => {
		const budget = reconnectBudget();
		expect(onSocketClose(false, budget)).toBe("reconnect");
		expect(onSocketClose(false, budget)).toBe("give_up");
		expect(onSocketClose(false, budget)).toBe("give_up");
		expect(budget.used).toBe(1);
		expect(CONNECTION_LOST).toMatch(/Reload/);
	});

	it("a close the page asked for is ignored and doesn't use up the reconnect", () => {
		const budget = reconnectBudget();
		expect(onSocketClose(true, budget)).toBe("ignore");
		expect(budget.used).toBe(0);
		expect(onSocketClose(false, budget)).toBe("reconnect");
	});

	it("a deliberate close is recognised from PartySocket's shouldReconnect flag", () => {
		expect(wasClosedOnPurpose({ target: { shouldReconnect: false } })).toBe(true);
		expect(wasClosedOnPurpose({ target: { shouldReconnect: true } })).toBe(false);
		expect(wasClosedOnPurpose({ target: null })).toBe(false);
		expect(wasClosedOnPurpose({})).toBe(false);
	});
});
