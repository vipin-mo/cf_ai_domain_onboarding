// The model, and the cost controls that wrap every call to it.
//
// - Every Workers AI call goes through the AI Gateway named in AI_GATEWAY_ID (which has
//   a daily budget policy). Without that variable there is no model (fail closed),
//   because createAI would otherwise fall back to an auto-created "default" gateway.
// - Before EVERY model call (each step of a turn), one slot is reserved in the global
//   daily counter. If none is left, the call is not made and the reply is LIMIT_MESSAGE.
//   If the counter can't be reached, the call isn't made either (fail closed) and the
//   reply is MODEL_ERROR_MESSAGE.
// - A model or gateway error becomes one of two fixed replies (replyForError):
//   - a usage limit gets LIMIT_MESSAGE: any 429 (including the gateway's daily budget
//     block, "Spending limit exceeded", which has no numeric code) or the older
//     spend-limit code 2045;
//   - anything else gets MODEL_ERROR_MESSAGE: a 400 (e.g. Workers AI refusing a
//     request), a 5xx, a 403 when no gateway policy allows the request, the network.
//   The log line keeps the category, status, any numeric gateway code and the gateway
//   log id, so the cases can be told apart; the error's message text is not logged.
import type {
	LanguageModelV4,
	LanguageModelV4Middleware,
	LanguageModelV4StreamPart,
	LanguageModelV4StreamResult,
} from "@ai-sdk/provider";
import { createAI } from "agents/models/ai-sdk";
import { wrapLanguageModel } from "ai";
import { LIMIT_MESSAGE, MODEL_ERROR_MESSAGE } from "./shared";

export { LIMIT_MESSAGE, MODEL_ERROR_MESSAGE };

export type LogEvent = Record<string, string | number | boolean | null>;
export type Log = (event: LogEvent) => void;

// Logs are JSON lines (Workers Logs indexes the fields). Only our own codes,
// hostnames and outcomes go in: never chat text, tokens, IPs or error messages.
export const logEvent: Log = (event) => console.log(JSON.stringify(event));

export function createGatewayModel(env: Env): LanguageModelV4 {
	if (!env.AI_GATEWAY_ID) throw new Error("AI_GATEWAY_ID is not set");
	const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
	return ai(env.MODEL_ID);
}

export interface LimitDeps {
	reserve: () => Promise<boolean>;
	log: Log;
}

export function limitedModel(model: LanguageModelV4, deps: LimitDeps): LanguageModelV4 {
	const middleware: LanguageModelV4Middleware = {
		specificationVersion: "v4",
		wrapStream: async ({ doStream }) => {
			const refused = await refusal(deps);
			if (refused) {
				deps.log({ event: "model_call_refused", reason: refused });
				return fixedReplyStream(refused === "daily_cap" ? LIMIT_MESSAGE : MODEL_ERROR_MESSAGE);
			}
			let result: LanguageModelV4StreamResult;
			try {
				result = await doStream();
			} catch (error) {
				if (isAbort(error)) throw error; // the user stopped the reply
				const info = describeModelError(error);
				deps.log({ event: "model_error", during: "start", ...info });
				return fixedReplyStream(replyForError(info));
			}
			return { ...result, stream: result.stream.pipeThrough(replaceStreamErrors(deps.log)) };
		},
		// Not used by the chat (it streams), but no call may skip the cap.
		wrapGenerate: async ({ doGenerate }) => {
			if (await refusal(deps)) throw new Error("Daily model call cap reached");
			return doGenerate();
		},
	};
	return wrapLanguageModel({ model, middleware });
}

// Why a call may not be made, or null if a slot was reserved. If the counter itself
// can't be reached, the call is refused too (fail closed: no count, no call).
async function refusal(deps: LimitDeps): Promise<"daily_cap" | "limiter_error" | null> {
	try {
		return (await deps.reserve()) ? null : "daily_cap";
	} catch {
		return "limiter_error";
	}
}

// Which fixed reply a model error gets (from describeModelError's fields): a usage
// limit gets LIMIT_MESSAGE, anything else MODEL_ERROR_MESSAGE.
export function replyForError(info: LogEvent): string {
	const isLimit = info.status === 429 || info.category === "rate-limit" || info.gatewayCode === 2045;
	return isLimit ? LIMIT_MESSAGE : MODEL_ERROR_MESSAGE;
}

// What a refused or failed call returns instead: a fixed message, as if the model had
// written it, so the reply ends normally and no error reaches the user.
function fixedReplyParts(text: string): LanguageModelV4StreamPart[] {
	const id = "fixed-reply";
	return [
		{ type: "text-start", id },
		{ type: "text-delta", id, delta: text },
		{ type: "text-end", id },
		{
			type: "finish",
			finishReason: { unified: "stop", raw: "limit" },
			usage: {
				inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
				outputTokens: { total: 0, text: 0, reasoning: 0 },
			},
		},
	];
}

function fixedReplyStream(text: string): LanguageModelV4StreamResult {
	return {
		stream: new ReadableStream<LanguageModelV4StreamPart>({
			start(controller) {
				controller.enqueue({ type: "stream-start", warnings: [] });
				for (const part of fixedReplyParts(text)) controller.enqueue(part);
				controller.close();
			},
		}),
	};
}

// An error in the middle of a stream also ends the reply with a fixed message.
function replaceStreamErrors(log: Log): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
	return new TransformStream({
		transform(part, controller) {
			if (part.type !== "error") {
				controller.enqueue(part);
				return;
			}
			const info = describeModelError(part.error);
			log({ event: "model_error", during: "stream", ...info });
			for (const fixed of fixedReplyParts(replyForError(info))) controller.enqueue(fixed);
			controller.terminate();
		},
	});
}

function isAbort(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "ResponseAborted");
}

// Fields worth logging from a model error (a CloudflareAIError from createAI, or
// anything else). The gateway's own numeric code (e.g. 2045) isn't in the SDK's
// table of known codes, so it is looked for in the message text too.
export function describeModelError(error: unknown): LogEvent {
	const e = asRecord(error);
	return {
		category: typeof e.code === "string" ? e.code : "unknown", // e.g. "rate-limit"
		status: typeof e.status === "number" ? e.status : null,
		gatewayCode: gatewayErrorCode(error),
		logId: typeof e.logId === "string" ? e.logId : null, // look it up in the gateway logs
	};
}

export function gatewayErrorCode(error: unknown): number | null {
	const e = asRecord(error);
	const data = asRecord(e.data);
	if (typeof data.code === "number") return data.code;
	const text = [messageOf(error), messageOf(e.cause), typeof e.responseBody === "string" ? e.responseBody : ""].join(" ");
	// Either JSON ("code": 2045) or the binding's "2045: Spend limit exceeded" style.
	const match = /"code"\s*:\s*(\d{4,5})\b/.exec(text) ?? /\b(\d{4,5})\s*:/.exec(text);
	return match ? Number(match[1]) : null;
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function messageOf(value: unknown): string {
	if (typeof value === "string") return value;
	const message = asRecord(value).message;
	return typeof message === "string" ? message : "";
}
