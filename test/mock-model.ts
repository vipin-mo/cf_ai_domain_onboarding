// Scripted stand-ins for the model. Each "turn" is what the model streams back for
// one call: some text, or a tool call. No real model is ever called in tests.
import type { LanguageModelV4StreamPart, LanguageModelV4StreamResult } from "@ai-sdk/provider";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";

const USAGE = {
	inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function streamOf(parts: LanguageModelV4StreamPart[]): LanguageModelV4StreamResult {
	return { stream: convertArrayToReadableStream<LanguageModelV4StreamPart>([{ type: "stream-start", warnings: [] }, ...parts]) };
}

export function textTurn(text: string): LanguageModelV4StreamResult {
	return streamOf([
		{ type: "text-start", id: "t1" },
		{ type: "text-delta", id: "t1", delta: text },
		{ type: "text-end", id: "t1" },
		{ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
	]);
}

// input is what the model wrote as the tool's arguments (any object, even invalid ones).
export function toolTurn(toolName: string, input: unknown, toolCallId = `call-${toolName}`): LanguageModelV4StreamResult {
	return streamOf([
		{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) },
		{ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE },
	]);
}

// One step with several tool calls (some models do this; Workers AI then refuses the
// history unless each call gets its own assistant message).
export function toolsTurn(...calls: { toolName: string; input: unknown; id: string }[]): LanguageModelV4StreamResult {
	return streamOf([
		...calls.map((c) => ({ type: "tool-call" as const, toolCallId: c.id, toolName: c.toolName, input: JSON.stringify(c.input) })),
		{ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE },
	]);
}

// A step with some text and then a tool call.
export function textThenToolTurn(text: string, toolName: string, input: unknown, toolCallId: string): LanguageModelV4StreamResult {
	return streamOf([
		{ type: "text-start", id: "t1" },
		{ type: "text-delta", id: "t1", delta: text },
		{ type: "text-end", id: "t1" },
		{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) },
		{ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE },
	]);
}

// A turn whose stream fails part way (after some text).
export function failingTurn(error: unknown): LanguageModelV4StreamResult {
	return streamOf([
		{ type: "text-start", id: "t1" },
		{ type: "text-delta", id: "t1", delta: "Let me" },
		{ type: "error", error },
	]);
}

// A model that plays the given turns in order, one per call. A call beyond the
// script fails the test (a call nobody expected).
export function scriptedModel(...turns: LanguageModelV4StreamResult[]): MockLanguageModelV4 {
	const queue = [...turns];
	return new MockLanguageModelV4({
		doStream: async () => {
			const next = queue.shift();
			if (!next) throw new Error("Unexpected extra model call");
			return next;
		},
	});
}

// Everything the model was sent across all its calls, as one string (to search for leaks).
export function promptText(model: MockLanguageModelV4): string {
	return JSON.stringify(model.doStreamCalls.map((call) => call.prompt));
}
