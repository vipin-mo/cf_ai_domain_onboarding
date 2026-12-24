// The cost controls around every model call (model.ts), with mocked models and a
// mocked AI binding. No real Workers AI call is made (test/setup.ts would fail it).
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { env } from "cloudflare:workers";
import { generateText, isStepCount, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	LIMIT_MESSAGE,
	createGatewayModel,
	describeModelError,
	gatewayErrorCode,
	limitedModel,
	type LogEvent,
} from "../src/model";
import { failingTurn, scriptedModel, textTurn, toolTurn } from "./mock-model";

// A reserve() that answers from a list (true = slot granted) and counts its calls.
function reserveFrom(...answers: boolean[]) {
	const reserve = vi.fn(async () => answers.shift() ?? false);
	return reserve;
}

function setup(model: LanguageModelV4, reserve = reserveFrom(true, true, true, true)) {
	const logs: LogEvent[] = [];
	const wrapped = limitedModel(model, { reserve, log: (event) => logs.push(event) });
	return { wrapped, reserve, logs };
}

// Runs a turn the way the agent does (no retries, a step cap) and returns all its text.
async function run(model: LanguageModelV4) {
	const result = streamText({
		model,
		prompt: "hello",
		tools: { ping: tool({ inputSchema: z.object({}), execute: async () => ({ ok: true }) }) },
		stopWhen: isStepCount(4),
		maxRetries: 0,
	});
	let text = "";
	for await (const delta of result.textStream) text += delta;
	return text;
}

// The two ways the gateway reports "spend limit exceeded" (code 2045) through the binding.
const GATEWAY_429_BODY = JSON.stringify({
	success: false,
	result: [],
	messages: [],
	error: [{ code: 2045, message: "Spend limit exceeded" }],
});
function gateway429Response() {
	return new Response(GATEWAY_429_BODY, {
		status: 429,
		headers: { "content-type": "application/json", "cf-aig-log-id": "01FAKE-GATEWAY-LOG-ID" },
	});
}

describe("the daily cap is checked before every model call", () => {
	it("cap reached: the reply is LIMIT_MESSAGE and the model is never called", async () => {
		const model = scriptedModel(textTurn("should not appear"));
		const { wrapped, reserve, logs } = setup(model, reserveFrom(false));
		expect(await run(wrapped)).toBe(LIMIT_MESSAGE);
		expect(model.doStreamCalls).toHaveLength(0);
		expect(reserve).toHaveBeenCalledTimes(1);
		expect(logs).toEqual([{ event: "model_call_refused", reason: "daily_cap" }]);
	});

	it("the counter can't be reached: the call is refused too (fail closed)", async () => {
		const model = scriptedModel(textTurn("should not appear"));
		const { wrapped, logs } = setup(
			model,
			vi.fn(async (): Promise<boolean> => {
				throw new Error("Durable Object unavailable");
			}),
		);
		expect(await run(wrapped)).toBe(LIMIT_MESSAGE);
		expect(model.doStreamCalls).toHaveLength(0);
		expect(logs).toEqual([{ event: "model_call_refused", reason: "limiter_error" }]);
	});

	it("each step of a turn reserves its own slot", async () => {
		const model = scriptedModel(toolTurn("ping", {}), textTurn("Done."));
		const { wrapped, reserve } = setup(model);
		expect(await run(wrapped)).toBe("Done.");
		expect(model.doStreamCalls).toHaveLength(2);
		expect(reserve).toHaveBeenCalledTimes(2);
	});

	it("cap reached in the middle of a turn: the next step is not sent to the model", async () => {
		const model = scriptedModel(toolTurn("ping", {}), textTurn("should not appear"));
		const { wrapped } = setup(model, reserveFrom(true, false));
		expect(await run(wrapped)).toBe(LIMIT_MESSAGE);
		expect(model.doStreamCalls).toHaveLength(1);
	});

	it("generateText (not used by the chat) is capped too", async () => {
		const model = scriptedModel();
		const { wrapped } = setup(model, reserveFrom(false));
		await expect(generateText({ model: wrapped, prompt: "hi", maxRetries: 0 })).rejects.toThrow(
			"Daily model call cap reached",
		);
		expect(model.doGenerateCalls).toHaveLength(0);
	});
});

describe("model and gateway errors become LIMIT_MESSAGE", () => {
	it("a gateway 429 (code 2045): one call, LIMIT_MESSAGE, and the code and log id are logged", async () => {
		vi.mocked(env.AI.run).mockResolvedValue(gateway429Response() as never);
		const { wrapped, logs } = setup(createGatewayModel(env));
		expect(await run(wrapped)).toBe(LIMIT_MESSAGE);
		expect(env.AI.run).toHaveBeenCalledTimes(1); // no retry
		expect(logs).toEqual([
			{
				event: "model_error",
				during: "start",
				category: "rate-limit",
				status: 429,
				gatewayCode: 2045,
				logId: "01FAKE-GATEWAY-LOG-ID",
			},
		]);
		// The error's message text is not logged.
		expect(JSON.stringify(logs)).not.toContain("Spend limit");
	});

	it("the binding throwing '2045: ...' is logged with code 2045", async () => {
		vi.mocked(env.AI.run).mockRejectedValue(new Error("2045: Spend limit exceeded"));
		const { wrapped, logs } = setup(createGatewayModel(env));
		expect(await run(wrapped)).toBe(LIMIT_MESSAGE);
		expect(logs[0]).toMatchObject({ event: "model_error", gatewayCode: 2045 });
	});

	it("any other model error (here a 500) also gives LIMIT_MESSAGE", async () => {
		vi.mocked(env.AI.run).mockResolvedValue(new Response("oops", { status: 500 }) as never);
		const { wrapped, logs } = setup(createGatewayModel(env));
		expect(await run(wrapped)).toBe(LIMIT_MESSAGE);
		expect(logs[0]).toMatchObject({ event: "model_error", category: "provider-error", status: 500, gatewayCode: null });
		expect(env.AI.run).toHaveBeenCalledTimes(1); // createAI doesn't retry on its own either
	});

	// The bodies AI Gateway's docs give for a Policies budget block (429, no numeric code)
	// and for a request no policy allows (403). Both are logged by status, without a code.
	it.each([
		[429, "rate-limit", { success: false, error: { message: "Spending limit exceeded", bucket: "b1", spent: 1000.42, limit: 1000 } }],
		[403, "auth", { success: false, error: { message: "Access denied by policy" } }],
	])("a gateway policy refusal (%i) also gives LIMIT_MESSAGE", async (status, category, body) => {
		vi.mocked(env.AI.run).mockResolvedValue(
			new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }) as never,
		);
		const { wrapped, logs } = setup(createGatewayModel(env));
		expect(await run(wrapped)).toBe(LIMIT_MESSAGE);
		expect(env.AI.run).toHaveBeenCalledTimes(1);
		expect(logs).toEqual([{ event: "model_error", during: "start", category, status, gatewayCode: null, logId: null }]);
	});

	it("an error part in the middle of the stream ends the reply with LIMIT_MESSAGE", async () => {
		const model = scriptedModel(failingTurn(new Error('{"code": 2045}')));
		const { wrapped, logs } = setup(model);
		expect(await run(wrapped)).toBe(`Let me${LIMIT_MESSAGE}`);
		expect(logs).toEqual([
			{ event: "model_error", during: "stream", category: "unknown", status: null, gatewayCode: 2045, logId: null },
		]);
	});

	it("the user stopping the reply (abort) is passed through, not turned into the message", async () => {
		const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
		const model = scriptedModel();
		model.doStream = async () => {
			throw abort;
		};
		const { wrapped } = setup(model);
		await expect(wrapped.doStream({ prompt: [] })).rejects.toBe(abort);
	});
});

describe("createGatewayModel", () => {
	it("sends every call through the AI Gateway named in AI_GATEWAY_ID, with MODEL_ID", async () => {
		vi.mocked(env.AI.run).mockResolvedValue(gateway429Response() as never);
		await run(createGatewayModel(env)).catch(() => undefined);
		const [modelId, , options] = vi.mocked(env.AI.run).mock.calls[0]!;
		expect(modelId).toBe(env.MODEL_ID);
		expect(env.MODEL_ID).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
		expect(options).toMatchObject({ gateway: { id: "cf-ai-domain-onboarding" } });
	});

	it("passes the output-token cap on to Workers AI as max_tokens", async () => {
		vi.mocked(env.AI.run).mockResolvedValue(gateway429Response() as never);
		await streamText({ model: createGatewayModel(env), prompt: "hi", maxOutputTokens: 400, maxRetries: 0 }).consumeStream();
		const [, inputs] = vi.mocked(env.AI.run).mock.calls[0]!;
		expect(inputs).toMatchObject({ max_tokens: 400 });
	});

	it("refuses to build a model without AI_GATEWAY_ID (no fallback to a default gateway)", () => {
		expect(() => createGatewayModel({ ...env, AI_GATEWAY_ID: "" } as unknown as Env)).toThrow("AI_GATEWAY_ID is not set");
		expect(env.AI.run).not.toHaveBeenCalled();
	});
});

describe("describeModelError / gatewayErrorCode", () => {
	it("prefers a numeric data.code", () => {
		expect(gatewayErrorCode({ data: { code: 3040 }, message: "2045: no" })).toBe(3040);
	});

	it.each([
		["binding style", { message: "2045: Spend limit exceeded" }, 2045],
		["JSON in the message", { message: 'AiError: {"code": 2045}' }, 2045],
		["JSON in the response body", { message: "x", responseBody: GATEWAY_429_BODY }, 2045],
		["in the cause", { message: "x", cause: new Error("2045: y") }, 2045],
		["no code", { message: "Too many requests" }, null],
		["not an object", "boom", null],
	])("%s", (_label, error, expected) => {
		expect(gatewayErrorCode(error)).toBe(expected);
	});

	it("returns only our fields, never the message", () => {
		expect(describeModelError(new Error("secret-looking text"))).toEqual({
			category: "unknown",
			status: null,
			gatewayCode: null,
			logId: null,
		});
	});
});
