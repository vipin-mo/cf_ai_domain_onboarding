// DNS checks over Cloudflare's DNS-over-HTTPS (DoH) JSON API.
//
// Safety rules:
// - The only URL ever fetched is DOH_ENDPOINT. The user's hostname goes into the
//   query string as data; we never connect to the hostname itself.
// - Only validated, canonical hostnames are queried (lowercase punycode, no trailing dot).
// - A lookup that didn't work (timeout, HTTP error, SERVFAIL, odd response) is
//   "lookup_failed", never "missing": we don't tell users to fix records that may be fine.
// - Results never contain raw record text. TXT records are attacker-controlled text,
//   so the model (and anything else reading a result) only sees outcomes.
// - Only this module can create a CheckResult, and the domain store only accepts
//   results created here. That's what makes "validated" mean "a real DNS check passed".

import { z } from "zod";
import { validateHostname } from "./hostname";

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
// The TXT record lives at _saas-verify.<hostname>, and must be exactly "saas-verify=<token>".
export const VERIFY_LABEL = "_saas-verify";
export const TOKEN_PREFIX = "saas-verify=";

const DEFAULT_TIMEOUT_MS = 5_000;
// Real DoH answers for our queries are a few KB at most (cloudflare.com's 20+ TXT records: 4 KB).
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_DNS_NAME_LENGTH = 253;
// _saas-verify.<hostname> must also fit in 253 characters.
export const MAX_VERIFIABLE_HOSTNAME_LENGTH = MAX_DNS_NAME_LENGTH - (VERIFY_LABEL.length + 1);
const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

// DNS record type numbers, as used in DoH JSON answers.
const RECORD_TYPE = { CNAME: 5, SOA: 6, TXT: 16 } as const;
type RecordTypeName = keyof typeof RECORD_TYPE;

// DNS response codes ("Status" in DoH JSON).
const STATUS_NOERROR = 0;
const STATUS_SERVFAIL = 2;
const STATUS_NXDOMAIN = 3;

// The fetch function is passed in, so tests can supply a fake and never touch real DNS.
export type DohFetch = (request: Request) => Promise<Response>;

export interface DnsOptions {
	fetch?: DohFetch;
	timeoutMs?: number;
	now?: () => number;
}

// Why a lookup failed. Safe to log: these are our own codes, not DNS data.
export type LookupFailure =
	| "timeout"
	| "network_error"
	| "http_status"
	| "not_dns_json"
	| "too_large"
	| "bad_json"
	| "bad_shape"
	| "servfail"
	| "unexpected_status";

export type RecordOutcome = "pass" | "missing" | "mismatch" | "lookup_failed";

export interface RecordCheck {
	readonly outcome: RecordOutcome;
	readonly failure?: LookupFailure;
}

// The brand symbol isn't exported, so other files can't write a CheckResult literal
// without a type cast. isCheckResult() below also catches casts, at runtime.
declare const checkResultBrand: unique symbol;

export type CheckResult = {
	readonly hostname: string;
	// What was checked: the store only accepts a result whose token and target are
	// still the domain's current ones (a check started before a re-plan can't validate).
	// Both are our own values, not DNS data.
	readonly cnameTarget: string; // normalized
	readonly token: string;
	readonly checkedAt: number;
	readonly outcome: "pass" | "fail" | "lookup_failed";
	readonly cname: RecordCheck;
	readonly txt: RecordCheck;
	readonly [checkResultBrand]: true;
};

const genuineResults = new WeakSet<object>();

// True only for objects created by checkDns in this module (copies don't count).
export function isCheckResult(value: unknown): value is CheckResult {
	return typeof value === "object" && value !== null && genuineResults.has(value);
}

export type ApexCheck =
	| { readonly outcome: "apex" | "not_apex" }
	| { readonly outcome: "lookup_failed"; readonly failure: LookupFailure };

// 16 random bytes as 32 hex characters.
export function generateVerificationToken(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function verificationName(hostname: string): string {
	return `${VERIFY_LABEL}.${hostname}`;
}

// DNS names are case-insensitive, and DNS returns them fully qualified ("target.example.").
export function normalizeDnsName(name: string): string {
	const lower = name.toLowerCase();
	return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

// DoH JSON returns TXT data in DNS "presentation format": each string in double
// quotes, several strings separated by spaces, e.g. "\"part one\" \"part two\"".
// A record can hold several strings (each at most 255 bytes); we join them, which
// is how long verification values are meant to be read. Returns null if the data
// isn't in that format, so it can never match.
export function parseTxtData(data: string): string | null {
	const strings: string[] = [];
	let i = 0;
	while (i < data.length) {
		if (data[i] === " ") {
			i++;
			continue;
		}
		if (data[i] !== '"') return null;
		i++;
		let current = "";
		for (;;) {
			if (i >= data.length) return null; // no closing quote
			const ch = data[i];
			if (ch === '"') {
				i++;
				break;
			}
			if (ch === "\\") {
				// \DDD is a byte in decimal (\059 is ";"); \X is X itself (\" or \\).
				const digits = data.slice(i + 1, i + 4);
				if (/^\d{3}$/.test(digits)) {
					const code = Number(digits);
					if (code > 255) return null;
					current += String.fromCharCode(code);
					i += 4;
					continue;
				}
				if (i + 1 >= data.length) return null;
				current += data[i + 1];
				i += 2;
				continue;
			}
			current += ch;
			i++;
		}
		strings.push(current);
	}
	return strings.length > 0 ? strings.join("") : null;
}

// Checks both records for one hostname. Never throws for DNS problems; it throws
// only for programming errors (a hostname or token that was never validated).
export async function checkDns(
	hostname: string,
	expected: { cnameTarget: string; token: string },
	options: DnsOptions = {},
): Promise<CheckResult> {
	requireValidatedHostname(hostname);
	if (hostname.length > MAX_VERIFIABLE_HOSTNAME_LENGTH) {
		throw new TypeError("Hostname is too long to add the verification label");
	}
	if (!TOKEN_PATTERN.test(expected.token)) throw new TypeError("Invalid verification token");
	const target = normalizeDnsName(expected.cnameTarget);
	if (target === "") throw new TypeError("Missing CNAME target");

	const [cnameQuery, txtQuery] = await Promise.all([
		queryDoh(hostname, "CNAME", options),
		queryDoh(verificationName(hostname), "TXT", options),
	]);

	// Exact comparisons only: no suffix or substring matching.
	const cname = classify(cnameQuery, (data) => normalizeDnsName(data) === target);
	const txt = classify(txtQuery, (data) => parseTxtData(data) === TOKEN_PREFIX + expected.token);

	const outcome =
		cname.outcome === "pass" && txt.outcome === "pass"
			? "pass"
			: cname.outcome === "lookup_failed" || txt.outcome === "lookup_failed"
				? "lookup_failed"
				: "fail";

	const result = Object.freeze({
		hostname,
		cnameTarget: target,
		token: expected.token,
		checkedAt: (options.now ?? Date.now)(),
		outcome,
		cname,
		txt,
	}) as CheckResult;
	genuineResults.add(result);
	return result;
}

// Is this hostname the top of a DNS zone (where a CNAME isn't allowed)?
// If the lookup fails we say so and don't guess.
export async function checkApex(hostname: string, options: DnsOptions = {}): Promise<ApexCheck> {
	requireValidatedHostname(hostname);
	const query = await queryDoh(hostname, "SOA", options);
	if (!query.ok) return { outcome: "lookup_failed", failure: query.failure };
	// Resolvers follow CNAMEs: asking for www.github.com's SOA returns a CNAME to
	// github.com plus github.com's SOA. Only an SOA for this exact name means apex.
	const ownSoa = query.answers.some((answer) => normalizeDnsName(answer.name) === hostname);
	return { outcome: ownSoa ? "apex" : "not_apex" };
}

function requireValidatedHostname(hostname: string): void {
	const result = validateHostname(hostname);
	if (!result.ok || result.hostname !== hostname) {
		throw new TypeError("DNS checks need a validated, canonical hostname");
	}
}

function classify(query: QueryResult, matches: (data: string) => boolean): RecordCheck {
	if (!query.ok) return Object.freeze({ outcome: "lookup_failed", failure: query.failure });
	if (query.answers.length === 0) return Object.freeze({ outcome: "missing" });
	return Object.freeze({
		outcome: query.answers.some((answer) => matches(answer.data)) ? "pass" : "mismatch",
	});
}

// The parts of a DoH JSON response we use; other fields are ignored.
const DohResponseSchema = z.object({
	Status: z.number().int(),
	Answer: z
		.array(z.object({ name: z.string(), type: z.number().int(), data: z.string() }))
		.optional(),
});

type DohAnswer = { name: string; type: number; data: string };

type QueryResult =
	| { ok: true; answers: DohAnswer[] } // only answers of the requested type
	| { ok: false; failure: LookupFailure };

async function queryDoh(
	name: string,
	type: RecordTypeName,
	options: DnsOptions,
): Promise<QueryResult> {
	// Calling the global fetch through a wrapper: workerd throws "Illegal invocation"
	// if fetch is called as a method of another object (options.fetch(...)).
	const fetchFn = options.fetch ?? ((request: Request) => fetch(request));
	const request = new Request(`${DOH_ENDPOINT}?${new URLSearchParams({ name, type })}`, {
		method: "GET",
		headers: { accept: "application/dns-json" },
		redirect: "error", // needs the fetch_redirect_error compatibility flag
		signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
	});
	const failed = (failure: LookupFailure): QueryResult => ({ ok: false, failure });

	try {
		const response = await fetchFn(request);
		if (response.status !== 200) {
			await response.body?.cancel();
			return failed("http_status");
		}
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType.split(";")[0]?.trim().toLowerCase() !== "application/dns-json") {
			await response.body?.cancel();
			return failed("not_dns_json");
		}
		const body = await readLimited(response, MAX_RESPONSE_BYTES);
		if (body === null) return failed("too_large");

		let json: unknown;
		try {
			// fatal: invalid UTF-8 throws instead of being silently replaced.
			json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
		} catch {
			return failed("bad_json");
		}
		const parsed = DohResponseSchema.safeParse(json);
		if (!parsed.success) return failed("bad_shape");

		const { Status, Answer = [] } = parsed.data;
		// NXDOMAIN: the name doesn't exist. For us that's the same as "no such record".
		if (Status === STATUS_NXDOMAIN) return { ok: true, answers: [] };
		if (Status === STATUS_SERVFAIL) return failed("servfail");
		if (Status !== STATUS_NOERROR) return failed("unexpected_status");
		// Count only answers of the type we asked for. A TXT query for a name that is
		// a CNAME also returns the CNAME record itself, which must not count as a TXT.
		const wanted = RECORD_TYPE[type];
		return { ok: true, answers: Answer.filter((answer) => answer.type === wanted) };
	} catch {
		// fetch rejected (network error, refused redirect) or the timeout fired.
		return failed(request.signal.aborted ? "timeout" : "network_error");
	}
}

// Reads the body, giving up (null) as soon as it exceeds maxBytes, so a huge
// response is never fully read into memory.
async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array | null> {
	const declared = Number(response.headers.get("content-length"));
	if (declared > maxBytes) {
		await response.body?.cancel();
		return null;
	}
	if (!response.body) return new Uint8Array(0);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}
