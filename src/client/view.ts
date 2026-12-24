// Turns one chat message into the blocks the page shows. Pure (no React, no DOM), so
// it is tested directly.
//
// - Text parts become text blocks (one per part, so a reply cut off by the limit
//   message shows as two paragraphs, not run together). The page renders them as React text, never as
//   HTML, so markup in model output shows up as literal characters.
// - The records card and every status come from our three tools' outputs, read by
//   wire.ts. Nothing is taken from the model's text.
// - A tool call we don't know (the model invented a name: an AI SDK "dynamic-tool"
//   part, or any other "tool-*" type) becomes one fixed note. Its name and input are
//   not shown, and nothing runs.
// - A tool that hasn't finished shows a fixed "working" line; a failed one shows a
//   fixed line (its error text isn't shown).
// - Other parts (reasoning, step markers, files, sources) are skipped.
import { LIMIT_MESSAGE, MODEL_ERROR_MESSAGE } from "../shared";
import {
	parseCheckResult,
	parsePlanResult,
	parseStatusResult,
	type CheckSummary,
	type DnsRecord,
	type DomainStatus,
} from "./wire";

export type Block =
	| { kind: "text"; text: string }
	| { kind: "limit" } // the usage-limit reply
	| { kind: "model_error" } // the reply for any other model error
	| { kind: "records"; hostname: string; status: DomainStatus; created: boolean; records: DnsRecord[] }
	| ({ kind: "check"; hostname: string; status: DomainStatus } & CheckSummary)
	| { kind: "status"; hostname: string; status: DomainStatus; lastCheck: (CheckSummary & { at: number }) | null }
	| { kind: "tool_failure"; message: string } // a tool's own fixed failure text
	| { kind: "working"; label: string }
	| { kind: "tool_error" }
	| { kind: "unknown_tool" };

export const KNOWN_TOOLS = ["plan_records", "check_dns", "get_status"] as const;
type KnownTool = (typeof KNOWN_TOOLS)[number];

const WORKING_LABELS: Record<KnownTool, string> = {
	plan_records: "Planning DNS records…",
	check_dns: "Checking DNS…",
	get_status: "Reading status…",
};

export const NOTES = {
	unknown_tool: "The assistant asked for a tool that doesn't exist. Nothing was run.",
	tool_error: "That step failed. Nothing was changed.",
	unreadable: "This result couldn't be shown.",
} as const;

type Part = Record<string, unknown>;

export function blocksFor(message: { role?: unknown; parts?: readonly unknown[] }): Block[] {
	const fromAssistant = message.role === "assistant";
	const blocks: Block[] = [];
	for (const raw of message.parts ?? []) {
		if (typeof raw !== "object" || raw === null) continue;
		const block = blockFor(raw as Part, fromAssistant);
		if (block) blocks.push(block);
	}
	return blocks;
}

function blockFor(part: Part, fromAssistant: boolean): Block | null {
	const type = part.type;
	if (type === "text") {
		const text = typeof part.text === "string" ? part.text : "";
		if (text.trim() === "") return null;
		// The two fixed replies arrive as ordinary assistant text, each in its own text part.
		if (fromAssistant && text.trim() === LIMIT_MESSAGE) return { kind: "limit" };
		if (fromAssistant && text.trim() === MODEL_ERROR_MESSAGE) return { kind: "model_error" };
		return { kind: "text", text };
	}
	if (type === "dynamic-tool") return { kind: "unknown_tool" };
	if (typeof type !== "string" || !type.startsWith("tool-")) return null;

	const name = type.slice("tool-".length);
	if (!isKnownTool(name)) return { kind: "unknown_tool" };
	switch (part.state) {
		case "input-streaming":
		case "input-available":
		case "approval-requested":
		case "approval-responded":
			return { kind: "working", label: WORKING_LABELS[name] };
		case "output-available":
			return outputBlock(name, part.output);
		case "output-error":
		case "output-denied":
			return { kind: "tool_error" };
		default:
			return null;
	}
}

function isKnownTool(name: string): name is KnownTool {
	return (KNOWN_TOOLS as readonly string[]).includes(name);
}

function outputBlock(name: KnownTool, output: unknown): Block {
	const unreadable: Block = { kind: "tool_failure", message: NOTES.unreadable };
	if (name === "plan_records") {
		const r = parsePlanResult(output);
		if (!r) return unreadable;
		if (!r.ok) return { kind: "tool_failure", message: r.message };
		return { kind: "records", hostname: r.hostname, status: r.status, created: r.created, records: r.records };
	}
	if (name === "check_dns") {
		const r = parseCheckResult(output);
		if (!r) return unreadable;
		if (!r.ok) return { kind: "tool_failure", message: r.message };
		return { kind: "check", hostname: r.hostname, status: r.status, outcome: r.outcome, cname: r.cname, txt: r.txt };
	}
	const r = parseStatusResult(output);
	if (!r) return unreadable;
	if (!r.ok) return { kind: "tool_failure", message: r.message };
	return { kind: "status", hostname: r.hostname, status: r.status, lastCheck: r.lastCheck };
}

// Labels shared by the chat blocks and the Domains panel.
export const STATUS_LABELS: Record<DomainStatus, string> = {
	pending: "Pending",
	validated: "Validated",
};

export const RECORD_OUTCOME_LABELS: Record<CheckSummary["cname"], string> = {
	pass: "found, correct",
	missing: "not found",
	mismatch: "found, wrong value",
	lookup_failed: "lookup failed",
};

export const CHECK_OUTCOME_LABELS: Record<CheckSummary["outcome"], string> = {
	pass: "Both records are correct.",
	fail: "Not ready yet.",
	lookup_failed: "The DNS lookup failed. Try again in a moment.",
};
