// The model's three tools. None of them can set status:
//   plan_records -> store.plan       (new rows start 'pending'; existing plans are returned unchanged)
//   check_dns    -> store.checkAndRecord (the only path to 'validated': a real DNS check)
//   get_status   -> store.get        (read only)
//
// - Every hostname the model passes is validated again here; the model's raw text is
//   never stored, queried or echoed back (outputs use the canonical hostname only).
// - Outputs are built field by field. Check outputs contain outcomes only, never DNS
//   record text.
// - plan_records' output carries the records the user must create, for the UI to show.
//   The model gets a version without the values (toModelOutput), so it can't retype
//   them, correctly or not; it tells the user to copy them from the card.
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { TOKEN_PREFIX, checkApex, verificationName, type DnsOptions, type RecordOutcome } from "./dns";
import { MAX_DOMAINS, type CheckOutcome, type DomainRecord, type DomainStatus, type DomainStore } from "./domains";
import { HOSTNAME_ERROR_MESSAGES, validateHostname, type HostnameError } from "./hostname";
import type { Log } from "./model";

export interface ToolDeps {
	store: DomainStore;
	cnameTarget: string; // SAAS_CNAME_TARGET
	dns?: DnsOptions; // tests pass a fake DNS; production uses the real fetch
	log: Log;
	// Told about every successful plan and every recorded check (the agent starts or
	// stops automatic re-checks and updates the Domains panel). They can't change status.
	onPlanned?: (domain: DomainRecord, created: boolean) => Promise<void>;
	onChecked?: (domain: DomainRecord) => Promise<void>;
}

export interface DnsRecordToCreate {
	type: "CNAME" | "TXT";
	name: string;
	value: string;
}

export type ToolFailure = {
	ok: false;
	error: "invalid_hostname" | "not_planned" | "apex" | "apex_check_failed" | "limit_reached" | "too_long_to_verify" | "check_not_recorded";
	reason?: HostnameError;
	message: string; // fixed text, never containing the model's input
};

export type PlanOutput =
	| { ok: true; hostname: string; status: DomainStatus; created: boolean; records: DnsRecordToCreate[] }
	| ToolFailure;

export type CheckOutput =
	| { ok: true; hostname: string; status: DomainStatus; outcome: CheckOutcome; cname: RecordOutcome; txt: RecordOutcome }
	| ToolFailure;

export type StatusOutput =
	| {
			ok: true;
			hostname: string;
			status: DomainStatus;
			lastCheck: { outcome: CheckOutcome; cname: RecordOutcome; txt: RecordOutcome; at: number } | null;
	  }
	| ToolFailure;

export const TOOL_MESSAGES = {
	not_planned: "That hostname hasn't been planned yet. Ask me to plan its DNS records first.",
	apex_check_failed:
		"I couldn't check whether that is a root domain because the DNS lookup failed. Please try again in a moment.",
	limit_reached: `This demo allows at most ${MAX_DOMAINS} domains. Remove one in the panel first.`,
	too_long_to_verify:
		"That hostname is too long to verify: the verification record's name would exceed the 253-character DNS limit.",
	check_not_recorded: "The domain's plan changed while it was being checked. Please check again.",
} as const;

// Only `hostname`. Extra fields the model invents (like status: "validated") are dropped.
const hostnameInput = z.object({
	hostname: z.string().describe("The customer's hostname, for example shop.acme.com"),
});

export function createTools(deps: ToolDeps) {
	return {
		plan_records: tool({
			description:
				"Plan the two DNS records (a CNAME and a TXT) that connect a customer's hostname. " +
				"The records are shown to the user in a card; their values are not returned to you.",
			inputSchema: hostnameInput,
			execute: ({ hostname }) => planRecords(deps, hostname),
			// The model sees whether it worked, not the record values.
			toModelOutput: ({ output }) => ({
				type: "json",
				value: output.ok
					? { ok: true, hostname: output.hostname, status: output.status, created: output.created, recordsShownToUserInCard: true }
					: output,
			}),
		}),
		check_dns: tool({
			description:
				"Check the hostname's CNAME and TXT records in DNS now and update its status. " +
				"This is the only way a domain becomes validated.",
			inputSchema: hostnameInput,
			execute: ({ hostname }) => checkRecords(deps, hostname),
		}),
		get_status: tool({
			description: "Read a planned hostname's current status and its last check.",
			inputSchema: hostnameInput,
			execute: async ({ hostname }) => getStatus(deps, hostname),
		}),
	} satisfies ToolSet;
}

export async function planRecords(deps: ToolDeps, input: string): Promise<PlanOutput> {
	const valid = validateHostname(input);
	if (!valid.ok) return invalid(valid.error, valid.message);
	const hostname = valid.hostname;

	// A new plan needs the deeper apex check (catches acme.co.uk); an existing one was checked already.
	if (!deps.store.get(hostname)) {
		const apex = await checkApex(hostname, deps.dns);
		if (apex.outcome === "apex") return failure("apex", HOSTNAME_ERROR_MESSAGES.apex);
		if (apex.outcome === "lookup_failed") {
			deps.log({ event: "plan_records", hostname, outcome: "apex_check_failed", failure: apex.failure });
			return failure("apex_check_failed", TOOL_MESSAGES.apex_check_failed);
		}
	}

	const planned = deps.store.plan(hostname, deps.cnameTarget);
	if (!planned.ok) return failure(planned.reason, TOOL_MESSAGES[planned.reason]);
	const domain = planned.domain;
	deps.log({ event: "plan_records", hostname, outcome: planned.created ? "created" : "existing" });
	await deps.onPlanned?.(domain, planned.created);
	return { ok: true, hostname: domain.hostname, status: domain.status, created: planned.created, records: recordsFor(domain) };
}

// The two records the user must create for a planned domain (shown in the UI only).
export function recordsFor(domain: DomainRecord): DnsRecordToCreate[] {
	return [
		{ type: "CNAME", name: domain.hostname, value: domain.cnameTarget },
		{ type: "TXT", name: verificationName(domain.hostname), value: `${TOKEN_PREFIX}${domain.token}` },
	];
}

export async function checkRecords(deps: ToolDeps, input: string): Promise<CheckOutput> {
	const valid = validateHostname(input);
	if (!valid.ok) return invalid(valid.error, valid.message);
	const recorded = await deps.store.checkAndRecord(valid.hostname, deps.dns);
	if (!recorded.recorded) {
		if (recorded.reason === "unknown_domain") return failure("not_planned", TOOL_MESSAGES.not_planned);
		deps.log({ event: "check_dns", hostname: valid.hostname, outcome: "not_recorded", reason: recorded.reason });
		return failure("check_not_recorded", TOOL_MESSAGES.check_not_recorded);
	}
	const { domain } = recorded;
	const last = domain.lastCheck!; // just recorded
	deps.log({ event: "check_dns", hostname: domain.hostname, outcome: last.outcome, status: domain.status });
	await deps.onChecked?.(domain);
	return { ok: true, hostname: domain.hostname, status: domain.status, outcome: last.outcome, cname: last.cname, txt: last.txt };
}

export function getStatus(deps: ToolDeps, input: string): StatusOutput {
	const valid = validateHostname(input);
	if (!valid.ok) return invalid(valid.error, valid.message);
	const domain = deps.store.get(valid.hostname);
	if (!domain) return failure("not_planned", TOOL_MESSAGES.not_planned);
	return {
		ok: true,
		hostname: domain.hostname,
		status: domain.status,
		lastCheck: domain.lastCheck && {
			outcome: domain.lastCheck.outcome,
			cname: domain.lastCheck.cname,
			txt: domain.lastCheck.txt,
			at: domain.lastCheck.at,
		},
	};
}

function invalid(reason: HostnameError, message: string): ToolFailure {
	return { ok: false, error: "invalid_hostname", reason, message };
}

function failure(error: ToolFailure["error"], message: string): ToolFailure {
	return { ok: false, error, message };
}
