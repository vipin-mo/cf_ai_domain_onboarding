// The chat agent: one Durable Object per visitor, named after the verified session id.
//
// Each chat turn goes through these checks, in order, before any model call:
//   1. the newest user message is at most MAX_MESSAGE_CHARS long   (else TOO_LONG_MESSAGE)
//   2. the per-session rate limit allows another turn               (else LIMIT_MESSAGE)
//   3. the model can be built (AI_GATEWAY_ID is set)                (else MODEL_ERROR_MESSAGE)
// Then every model call (each step of the turn) reserves a slot in the global daily
// counter first (see limitedModel in model.ts). Which tools each step may call, and the
// rule that a turn always ends with text, are in turn.ts.
//
// Every browser connection is readonly: it can't change agent state or push its own
// version of the chat history. A chat request from it only adds new user messages;
// earlier messages come from storage, so a forged assistant message or tool result
// never reaches the model.
//
// The Domains panel uses four callables: addDomain, checkNow, removeDomain, listDomains.
// They run the same code as the chat tools (tools.ts); none of them can set status.
// checkNow is limited to MANUAL_CHECKS_PER_MINUTE per session (this agent is the session).
//
// Automatic re-checks (rechecks.ts) make no model calls. All planned domains share one
// SDK schedule (one alarm), due at the earliest domain's next re-check.
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { callable } from "agents";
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
import { DomainStore, type CheckOutcome, type DomainRecord, type DomainStatus } from "./domains";
import { validateHostname } from "./hostname";
import { LIMIT_MESSAGE, MODEL_ERROR_MESSAGE, createGatewayModel, limitedModel, logEvent } from "./model";
import { RecheckStore, type Recheck } from "./rechecks";
import {
	checkRecords,
	createTools,
	planRecords,
	recordsFor,
	type CheckOutput,
	type DnsRecordToCreate,
	type PlanOutput,
	type ToolDeps,
	type ToolFailure,
} from "./tools";
import { MAX_MESSAGE_CHARS } from "./shared";
import { activeToolsFor, withAnswerGuard } from "./turn";
import { reserveModelCall } from "./usage";

export { MAX_MESSAGE_CHARS };
export const MAX_STEPS = 2; // model calls per turn: one tool round, then the answer (turn.ts)
export const MAX_OUTPUT_TOKENS = 400; // per model call
export const CONTEXT_MESSAGES = 10; // recent chat messages sent to the model
export const TOO_LONG_MESSAGE = `Please keep messages under ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters.`;
export const MANUAL_CHECKS_PER_MINUTE = 6;
export const RATE_LIMITED_MESSAGE = "Too many checks in a short time. Please wait a minute and try again.";
export const RECHECK_CALLBACK = "runDueRechecks";

// What the Domains panel gets for each domain, built field by field.
export interface DomainView {
	hostname: string;
	status: DomainStatus;
	records: DnsRecordToCreate[];
	lastCheck: { outcome: CheckOutcome; cname: string; txt: string; at: number } | null;
	autoRecheck: { attempts: number; nextAt: number } | null; // null: stopped or never started
}

export type CheckNowOutput = CheckOutput | { ok: false; error: "rate_limited"; message: string };
export type RemoveOutput = { ok: true; hostname: string; removed: boolean } | ToolFailure;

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

	#rechecks?: RecheckStore;
	get rechecks(): RecheckStore {
		this.#rechecks ??= new RecheckStore(this.ctx.storage.sql);
		return this.#rechecks;
	}

	// server.ts passes the verified session's expiry (ms) as props. The SDK hands props
	// to onStart when the agent first starts, which for a new agent is always a request
	// through server.ts. It's stored once: no re-check is scheduled after it.
	onStart(props?: unknown): void {
		const expiresAt = (props as { sessionExpiresAt?: unknown } | undefined)?.sessionExpiresAt;
		if (typeof expiresAt === "number") this.rechecks.rememberSessionExpiry(expiresAt);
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
			return textReply(MODEL_ERROR_MESSAGE);
		}

		const tools = createTools(this.toolDeps());
		const result = streamText({
			// The guard is outside the limit wrapper, so the limit message counts as an answer.
			model: withAnswerGuard(
				limitedModel(model, {
					reserve: () => agentDeps.reserveModelCall(this.env),
					log: logEvent,
				}),
				logEvent,
			),
			// Built before every model call, not once per turn: check_dns can change a
			// domain's status in the middle of a turn, and the next call must see the new one.
			// The messages so far are split to one tool call per assistant message: Workers AI
			// refuses a message with several (a step with two calls would otherwise break the
			// next step of the same turn).
			// activeTools: one tool round per turn; after it, and on the last step, no tools (turn.ts).
			prepareStep: ({ messages, stepNumber, steps }) => ({
				instructions: systemPrompt(this.domains.list()),
				messages: oneToolCallPerMessage(messages),
				activeTools: activeToolsFor(
					stepNumber,
					MAX_STEPS,
					steps.flatMap((step) => step.toolCalls.map((call) => call.toolName)),
				),
			}),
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

	// ---- The Domains panel (callables over the readonly WebSocket) ----
	// Arguments come from the browser as JSON, so anything that isn't a string is treated
	// as an empty hostname (refused by validation).

	@callable()
	async addDomain(hostname: unknown): Promise<PlanOutput> {
		return planRecords(this.toolDeps(), asText(hostname));
	}

	@callable()
	async checkNow(hostname: unknown): Promise<CheckNowOutput> {
		if (!this.takeManualCheckSlot(Date.now())) {
			logEvent({ event: "check_now_refused", reason: "rate_limit" });
			return { ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE };
		}
		return checkRecords(this.toolDeps(), asText(hostname));
	}

	@callable()
	async removeDomain(hostname: unknown): Promise<RemoveOutput> {
		const valid = validateHostname(asText(hostname));
		if (!valid.ok) return { ok: false, error: "invalid_hostname", reason: valid.error, message: valid.message };
		const removed = this.domains.remove(valid.hostname);
		this.rechecks.stop(valid.hostname); // whatever plan it belonged to
		await this.syncSchedule();
		this.broadcastDomains();
		logEvent({ event: "remove_domain", hostname: valid.hostname, removed });
		return { ok: true, hostname: valid.hostname, removed };
	}

	@callable()
	listDomains(): DomainView[] {
		return this.domains.list().map((domain) => {
			const recheck = this.rechecks.get(domain.hostname);
			return {
				hostname: domain.hostname,
				status: domain.status,
				records: recordsFor(domain),
				lastCheck: domain.lastCheck && {
					outcome: domain.lastCheck.outcome,
					cname: domain.lastCheck.cname,
					txt: domain.lastCheck.txt,
					at: domain.lastCheck.at,
				},
				autoRecheck:
					recheck && recheck.token === domain.token ? { attempts: recheck.attempts, nextAt: recheck.nextAt } : null,
			};
		});
	}

	// ---- Automatic re-checks ----

	// The SDK calls this when the schedule is due (by name; it is not a callable).
	async runDueRechecks(): Promise<void> {
		for (const recheck of this.rechecks.due(Date.now())) {
			try {
				await this.recheckOne(recheck);
			} catch {
				// Never let an error stop the other domains or make the SDK retry the batch.
				logEvent({ event: "recheck", hostname: recheck.hostname, outcome: "error" });
				this.rechecks.recordAttempt(recheck.hostname, recheck.token, Date.now());
			}
		}
		await this.syncSchedule();
		this.broadcastDomains();
	}

	private async recheckOne(recheck: Recheck): Promise<void> {
		const { hostname, token } = recheck;
		const domain = this.domains.get(hostname);
		if (!domain || domain.token !== token || domain.status === "validated") {
			this.rechecks.stop(hostname, token);
			return;
		}
		// The same path as every check: the store checks with its stored values and
		// accepts the result only if the plan is unchanged when the lookups finish.
		const result = await this.domains.checkAndRecord(hostname, agentDeps.dns);
		if (!result.recorded && (result.reason === "unknown_domain" || result.reason === "plan_changed")) {
			// Removed or re-planned while the lookups ran: stop this plan's re-checks only.
			// (recordAttempt's token check would also leave the new plan alone; this branch
			// makes it explicit and logs why.)
			this.rechecks.stop(hostname, token);
			logEvent({ event: "recheck", hostname, outcome: "not_recorded", reason: result.reason });
			return;
		}
		if (result.recorded && result.domain.status === "validated") {
			this.rechecks.stop(hostname, token);
			logEvent({ event: "recheck", hostname, outcome: "validated", attempt: recheck.attempts + 1 });
			return;
		}
		const nextAt = this.rechecks.recordAttempt(hostname, token, Date.now());
		logEvent({
			event: "recheck",
			hostname,
			outcome: result.recorded ? result.domain.lastCheck!.outcome : "not_recorded",
			attempt: recheck.attempts + 1,
			nextAt: nextAt ?? "stopped",
		});
	}

	// Keeps at most one re-check schedule: due at the earliest domain's next re-check,
	// or none. Calls are chained so two changes at once can't create two schedules.
	#syncing: Promise<void> = Promise.resolve();
	private syncSchedule(): Promise<void> {
		this.#syncing = this.#syncing.then(
			() => this.#syncScheduleNow(),
			() => this.#syncScheduleNow(),
		);
		return this.#syncing;
	}

	async #syncScheduleNow(): Promise<void> {
		const earliest = this.rechecks.earliest();
		const existing = (await this.listSchedules()).filter((schedule) => schedule.callback === RECHECK_CALLBACK);
		const upToDate = earliest !== null && existing.length === 1 && existing[0]!.time * 1000 === earliest;
		if (upToDate) return;
		for (const schedule of existing) await this.cancelSchedule(schedule.id);
		if (earliest !== null) await this.schedule(new Date(earliest), RECHECK_CALLBACK);
	}

	private broadcastDomains(): void {
		this.broadcast(JSON.stringify({ type: "domains", domains: this.listDomains() }));
	}

	// ---- Shared by the chat tools and the callables ----

	private toolDeps(): ToolDeps {
		return {
			store: this.domains,
			cnameTarget: this.env.SAAS_CNAME_TARGET,
			dns: agentDeps.dns,
			log: logEvent,
			onPlanned: async (domain, created) => {
				// Only a new plan starts re-checks; asking again for an existing plan changes nothing.
				if (!created) return;
				this.rechecks.start(domain.hostname, domain.token, Date.now());
				await this.syncSchedule();
				this.broadcastDomains();
			},
			onChecked: async (domain) => {
				// A passing check (chat or Check now) ends re-checks. A failing manual check
				// doesn't extend or restart them.
				if (domain.status === "validated") {
					this.rechecks.stop(domain.hostname, domain.token);
					await this.syncSchedule();
				}
				this.broadcastDomains();
			},
		};
	}

	// At most MANUAL_CHECKS_PER_MINUTE Check now calls in any 60 seconds, counted in this
	// agent's SQLite. Exact (one Durable Object per session), unlike the edge rate limiters.
	private takeManualCheckSlot(now: number): boolean {
		const sql = this.ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS manual_checks (at INTEGER NOT NULL)");
		sql.exec("DELETE FROM manual_checks WHERE at <= ?", now - 60_000);
		const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM manual_checks").one().n;
		if (count >= MANUAL_CHECKS_PER_MINUTE) return false;
		sql.exec("INSERT INTO manual_checks (at) VALUES (?)", now);
		return true;
	}
}

function asText(value: unknown): string {
	return typeof value === "string" ? value : "";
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
			// step-start parts are kept: convertToModelMessages starts a new assistant message
			// at each one. Without them, all of a turn's tool calls merge into one message.
			const parts = message.parts.filter(
				(part) => isTextUIPart(part) || isToolUIPart(part) || part.type === "step-start",
			);
			if (parts.some((part) => part.type !== "step-start")) cleaned.push({ id: message.id, role: "assistant", parts });
		}
		// system messages from the history are dropped: the only system prompt is ours
	}

	const modelMessages = await convertToModelMessages(cleaned, { tools, ignoreIncompleteToolCalls: true });
	const pruned = pruneMessages({
		messages: modelMessages,
		reasoning: "all",
		toolCalls: "before-last-2-messages", // older tool calls and results are dropped
		emptyMessages: "remove",
	});
	// Split after pruning, so two calls made in the same (last) step are both kept.
	return oneToolCallPerMessage(pruned);
}

// Workers AI accepts at most one tool call per assistant message ("This model only
// supports single tool-calls at once!", a 400). An assistant message with several calls
// becomes one assistant message per call, each followed by a tool message with that
// call's result. Text and other parts stay with the first call. Nothing is dropped
// except results that match no call in the message (they can't be sent anyway).
export function oneToolCallPerMessage(messages: ModelMessage[]): ModelMessage[] {
	const out: ModelMessage[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role !== "assistant" || typeof message.content === "string") {
			out.push(message);
			continue;
		}
		const calls = message.content.filter((part) => part.type === "tool-call");
		if (calls.length <= 1) {
			out.push(message);
			continue;
		}
		const next = messages[i + 1];
		const results = next?.role === "tool" ? next.content : [];
		if (next?.role === "tool") i++; // its results are placed below
		const others = message.content.filter((part) => part.type !== "tool-call");
		calls.forEach((call, index) => {
			out.push({ ...message, content: index === 0 ? [...others, call] : [call] });
			const own = results.filter((part) => part.type === "tool-result" && part.toolCallId === call.toolCallId);
			if (own.length > 0) out.push({ role: "tool", content: own });
		});
	}
	return out;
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
		"When to use them:",
		"- Use check_dns or get_status only when the user asks you to check a domain or asks about its status.",
		"- After plan_records, don't check: the user hasn't created the records yet. Tell them to create the records shown in the card, and to ask you to check once they have.",
		"- Use tools in one step at most per reply. After the tool results, answer the user; don't call another tool.",
		"- Always finish with a short reply to the user.",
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
