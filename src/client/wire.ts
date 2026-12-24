// Reads what the agent sends: tool outputs inside chat messages, callable results and
// the "domains" broadcast. Everything arrives as JSON, so each value is checked field
// by field and anything unexpected becomes null (the UI then shows nothing, or a fixed
// note). The UI only ever shows values that passed through these functions.
//
// Status comes only from here: a tool's output or the agent's domain list. The
// model's text is never read for status.

export type DomainStatus = "pending" | "validated";
export type CheckOutcome = "pass" | "fail" | "lookup_failed";
export type RecordOutcome = "pass" | "missing" | "mismatch" | "lookup_failed";

export interface DnsRecord {
	type: "CNAME" | "TXT";
	name: string;
	value: string;
}

export interface CheckSummary {
	outcome: CheckOutcome;
	cname: RecordOutcome;
	txt: RecordOutcome;
}

export interface Failure {
	ok: false;
	error: string;
	message: string;
}

export type PlanResult = { ok: true; hostname: string; status: DomainStatus; created: boolean; records: DnsRecord[] } | Failure;
export type CheckResult = ({ ok: true; hostname: string; status: DomainStatus } & CheckSummary) | Failure;
export type StatusResult =
	| { ok: true; hostname: string; status: DomainStatus; lastCheck: (CheckSummary & { at: number }) | null }
	| Failure;
export type RemoveResult = { ok: true; hostname: string; removed: boolean } | Failure;

export interface DomainView {
	hostname: string;
	status: DomainStatus;
	records: DnsRecord[];
	lastCheck: (CheckSummary & { at: number }) | null;
	autoRecheck: { attempts: number; nextAt: number } | null;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const oneOf =
	<T extends string>(...values: T[]) =>
	(v: unknown): v is T =>
		values.includes(v as T);

const isStatus = oneOf<DomainStatus>("pending", "validated");
const isCheckOutcome = oneOf<CheckOutcome>("pass", "fail", "lookup_failed");
const isRecordOutcome = oneOf<RecordOutcome>("pass", "missing", "mismatch", "lookup_failed");

// A failure from a tool or callable. The message is the agent's fixed text.
export function parseFailure(v: unknown): Failure | null {
	if (!isObj(v) || v.ok !== false || !isStr(v.error) || !isStr(v.message)) return null;
	return { ok: false, error: v.error, message: v.message };
}

export function parseRecords(v: unknown): DnsRecord[] | null {
	if (!Array.isArray(v) || v.length === 0) return null;
	const records: DnsRecord[] = [];
	for (const r of v) {
		if (!isObj(r) || (r.type !== "CNAME" && r.type !== "TXT") || !isStr(r.name) || !isStr(r.value)) return null;
		records.push({ type: r.type, name: r.name, value: r.value });
	}
	return records;
}

function parseCheckSummary(v: Obj): CheckSummary | null {
	if (!isCheckOutcome(v.outcome) || !isRecordOutcome(v.cname) || !isRecordOutcome(v.txt)) return null;
	return { outcome: v.outcome, cname: v.cname, txt: v.txt };
}

function parseLastCheck(v: unknown): (CheckSummary & { at: number }) | null | undefined {
	if (v === null) return null;
	if (!isObj(v) || !isNum(v.at)) return undefined; // undefined = malformed
	const summary = parseCheckSummary(v);
	return summary ? { ...summary, at: v.at } : undefined;
}

export function parsePlanResult(v: unknown): PlanResult | null {
	if (!isObj(v)) return null;
	if (v.ok === false) return parseFailure(v);
	if (v.ok !== true || !isStr(v.hostname) || !isStatus(v.status) || typeof v.created !== "boolean") return null;
	const records = parseRecords(v.records);
	if (!records) return null;
	return { ok: true, hostname: v.hostname, status: v.status, created: v.created, records };
}

// Also used for the "Check now" callable, whose extra failure is
// { ok: false, error: "rate_limited", message }.
export function parseCheckResult(v: unknown): CheckResult | null {
	if (!isObj(v)) return null;
	if (v.ok === false) return parseFailure(v);
	if (v.ok !== true || !isStr(v.hostname) || !isStatus(v.status)) return null;
	const summary = parseCheckSummary(v);
	return summary ? { ok: true, hostname: v.hostname, status: v.status, ...summary } : null;
}

export function parseStatusResult(v: unknown): StatusResult | null {
	if (!isObj(v)) return null;
	if (v.ok === false) return parseFailure(v);
	if (v.ok !== true || !isStr(v.hostname) || !isStatus(v.status)) return null;
	const lastCheck = parseLastCheck(v.lastCheck);
	if (lastCheck === undefined) return null;
	return { ok: true, hostname: v.hostname, status: v.status, lastCheck };
}

export function parseRemoveResult(v: unknown): RemoveResult | null {
	if (!isObj(v)) return null;
	if (v.ok === false) return parseFailure(v);
	if (v.ok !== true || !isStr(v.hostname) || typeof v.removed !== "boolean") return null;
	return { ok: true, hostname: v.hostname, removed: v.removed };
}

export function parseDomainView(v: unknown): DomainView | null {
	if (!isObj(v) || !isStr(v.hostname) || !isStatus(v.status)) return null;
	const records = parseRecords(v.records);
	const lastCheck = parseLastCheck(v.lastCheck);
	if (!records || lastCheck === undefined) return null;
	let autoRecheck: DomainView["autoRecheck"] = null;
	if (v.autoRecheck !== null) {
		const a = v.autoRecheck;
		if (!isObj(a) || !isNum(a.attempts) || !isNum(a.nextAt)) return null;
		autoRecheck = { attempts: a.attempts, nextAt: a.nextAt };
	}
	return { hostname: v.hostname, status: v.status, records, lastCheck, autoRecheck };
}

// The listDomains result. One malformed entry makes the whole list null, so the
// panel keeps its last good list instead of showing a partial one.
export function parseDomainList(v: unknown): DomainView[] | null {
	if (!Array.isArray(v)) return null;
	const list: DomainView[] = [];
	for (const item of v) {
		const domain = parseDomainView(item);
		if (!domain) return null;
		list.push(domain);
	}
	return list;
}

// A WebSocket message from the agent. Only {"type":"domains","domains":[...]} counts;
// chat, RPC and other SDK frames return null.
export function parseDomainsBroadcast(data: unknown): DomainView[] | null {
	if (!isStr(data)) return null;
	let message: unknown;
	try {
		message = JSON.parse(data);
	} catch {
		return null;
	}
	if (!isObj(message) || message.type !== "domains") return null;
	return parseDomainList(message.domains);
}
