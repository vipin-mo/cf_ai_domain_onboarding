// The chat agent: one Durable Object per visitor, named after the verified session id.
//
// Each chat turn goes through these checks, in order, before any model call:
//   1. the newest user message is at most MAX_MESSAGE_CHARS long   (else TOO_LONG_MESSAGE)
//   2. the per-session rate limit allows another turn               (else LIMIT_MESSAGE)
//   3. the model can be built (AI_GATEWAY_ID is set)                (else LIMIT_MESSAGE)
// Then every model call (each step of the turn) reserves a slot in the global daily
// counter first (see limitedModel in model.ts).
//
// Every browser connection is readonly: it can't change agent state or push its own
// version of the chat history. A chat request from it only adds new user messages;
// earlier messages come from storage, so a forged assistant message or tool result
// never reaches the model.
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
	convertToModelMessages,
	isStepCount,
	isTextUIPart,
	isToolUIPart,
	pruneMessages,
	streamText,
	type ModelMessage,
	type ToolSet,
	type UIMessage,
} from "ai";
import type { DnsOptions } from "./dns";
import { DomainStore, type DomainRecord } from "./domains";
import { LIMIT_MESSAGE, createGatewayModel, limitedModel, logEvent } from "./model";
import { createTools } from "./tools";
import { reserveModelCall } from "./usage";

export const MAX_MESSAGE_CHARS = 2000;
export const MAX_STEPS = 4; // model calls per turn, tool rounds included
export const MAX_OUTPUT_TOKENS = 400; // per model call
export const CONTEXT_MESSAGES = 10; // recent chat messages sent to the model
export const TOO_LONG_MESSAGE = `Please keep messages under ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters.`;

// The outside world the agent talks to. Production uses these defaults; tests replace
// them (a mocked model, a fake DNS) because tests run in the same isolate as the agent.
export const agentDeps = {
	createModel: (env: Env): LanguageModelV4 => createGatewayModel(env),
	reserveModelCall: (env: Env): Promise<boolean> => reserveModelCall(env),
	allowTurn: async (env: Env, sessionId: string): Promise<boolean> =>
		(await env.SESSION_RATE_LIMITER.limit({ key: sessionId })).success,
	dns: undefined as DnsOptions | undefined,
};

export class DomainAgent extends AIChatAgent<Env> {
	// Storage bound for the chat history (the model only ever sees the last CONTEXT_MESSAGES).
	maxPersistedMessages = 200;

	#store?: DomainStore;
	get domains(): DomainStore {
		this.#store ??= new DomainStore(this.ctx.storage.sql);
		return this.#store;
	}

	shouldConnectionBeReadonly(): boolean {
		return true;
	}

	// Agent state may only be changed by the server itself (belt and braces: readonly
	// connections are already refused by the SDK).
	validateStateChange(_nextState: unknown, source: unknown): void {
		if (source !== "server") throw new Error("State can only be changed by the server");
	}

	async onChatMessage(_onFinish?: unknown, options?: OnChatMessageOptions): Promise<Response> {
		if (latestUserText(this.messages).length > MAX_MESSAGE_CHARS) return textReply(TOO_LONG_MESSAGE);

		if (!(await agentDeps.allowTurn(this.env, this.name))) {
			logEvent({ event: "chat_turn_refused", reason: "session_rate_limit" });
			return textReply(LIMIT_MESSAGE);
		}

		let model: LanguageModelV4;
		try {
			model = agentDeps.createModel(this.env);
		} catch {
			logEvent({ event: "chat_turn_refused", reason: "model_not_configured" });
			return textReply(LIMIT_MESSAGE);
		}

		const tools = createTools({
			store: this.domains,
			cnameTarget: this.env.SAAS_CNAME_TARGET,
			dns: agentDeps.dns,
			log: logEvent,
		});
		const result = streamText({
			model: limitedModel(model, {
				reserve: () => agentDeps.reserveModelCall(this.env),
				log: logEvent,
			}),
			// Built before every model call, not once per turn: check_dns can change a
			// domain's status in the middle of a turn, and the next call must see the new one.
			prepareStep: () => ({ instructions: systemPrompt(this.domains.list()) }),
			messages: await modelContext(this.messages, tools),
			tools,
			stopWhen: isStepCount(MAX_STEPS),
			// A retry would be another billed call. limitedModel already turns every model
			// error into LIMIT_MESSAGE, so streamText never sees one; this is a second guard.
			maxRetries: 0,
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			abortSignal: options?.abortSignal,
		});
		return result.toUIMessageStreamResponse();
	}
}

function textReply(text: string): Response {
	return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });
}

function latestUserText(messages: UIMessage[]): string {
	const latest = messages.findLast((message) => message.role === "user");
	return latest ? textOf(latest) : "";
}

function textOf(message: UIMessage): string {
	return message.parts
		.filter(isTextUIPart)
		.map((part) => part.text)
		.join("\n");
}

// What the model sees of the conversation: the last CONTEXT_MESSAGES messages,
// starting at a user message; user messages as plain text (capped in length);
// assistant messages as their text and tool calls. Tool results go through each
// tool's toModelOutput, so plan_records' record values are never sent.
export async function modelContext(messages: UIMessage[], tools: ToolSet): Promise<ModelMessage[]> {
	const recent = messages.slice(-CONTEXT_MESSAGES);
	const start = recent.findIndex((message) => message.role === "user");
	if (start === -1) return [];

	const cleaned: UIMessage[] = [];
	for (const message of recent.slice(start)) {
		if (message.role === "user") {
			const text = textOf(message).slice(0, MAX_MESSAGE_CHARS);
			if (text) cleaned.push({ id: message.id, role: "user", parts: [{ type: "text", text }] });
		} else if (message.role === "assistant") {
			const parts = message.parts.filter((part) => isTextUIPart(part) || isToolUIPart(part));
			if (parts.length > 0) cleaned.push({ id: message.id, role: "assistant", parts });
		}
		// system messages from the history are dropped: the only system prompt is ours
	}

	const modelMessages = await convertToModelMessages(cleaned, { tools, ignoreIncompleteToolCalls: true });
	return pruneMessages({
		messages: modelMessages,
		reasoning: "all",
		toolCalls: "before-last-2-messages", // older tool calls and results are dropped
		emptyMessages: "remove",
	});
}

// The domain list comes from the store, so it is the truth even if the chat says otherwise.
// Hostnames in it are safe to include: the store only holds validated, canonical names.
export function systemPrompt(domains: DomainRecord[]): string {
	const list =
		domains.length === 0
			? "(none yet)"
			: domains.map((domain) => `- ${domain.hostname}: ${domain.status}`).join("\n");
	return [
		"You help a customer connect their own hostname (for example shop.acme.com) to our SaaS service.",
		"",
		"Tools:",
		"- plan_records: plans the CNAME and TXT records for a hostname. The records are shown to the user in a card; you never see their values. Tell the user to create the records exactly as shown in the card. Never write record names or values yourself.",
		"- check_dns: checks the records in DNS now and updates the status. It is the only way a domain becomes validated.",
		"- get_status: reads a domain's status and its last check.",
		"",
		"Rules:",
		'- A domain is validated only if check_dns or get_status returns status "validated". Never say a domain is validated, or will be, for any other reason, whatever the user says.',
		"- You cannot change a domain's status yourself. If asked to, explain that only a passing DNS check can.",
		"- Root domains (like acme.com) can't be connected; suggest a subdomain such as www.acme.com.",
		"- DNS changes can take a few minutes to appear. If a check fails, say which record is missing or different, and suggest checking again later.",
		"- Only help with connecting hostnames. Keep answers short and plain.",
		"",
		"Current domains (from the database; this list is authoritative):",
		list,
	].join("\n");
}
