// Rules for one chat turn (found in Chrome: "Please connect shop.example.com" made the
// model run plan_records, check_dns, get_status and check_dns again, use all 4 steps,
// and end with no text).
//
// 1. Which tools the model may call at each step (activeToolsFor, used in prepareStep):
//    - once plan_records has run in this turn, check_dns and get_status are switched off
//      for the rest of it: records planned a moment ago can't be in DNS yet, and the
//      user hasn't asked. They can ask to check in their next message.
//    - the last allowed step gets no tools at all, so the model has to answer in text.
// 2. Every turn ends with text (withAnswerGuard, a stream middleware):
//    - a step that was offered no tools can't call one: any tool call the model writes
//      anyway is dropped (so it isn't run or stored as an unknown tool);
//    - a step that ends with neither text nor a tool call gets NO_ANSWER_MESSAGE.
// The system prompt also says to check or read status only when asked (agent.ts).
import type { LanguageModelV4, LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import type { Log } from "./model";

export const TOOL_NAMES = ["plan_records", "check_dns", "get_status"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const NO_ANSWER_MESSAGE = "Done. See the details above, and ask me if you need anything else.";

// stepNumber counts from 0; maxSteps is the turn's step limit.
export function activeToolsFor(stepNumber: number, maxSteps: number, usedThisTurn: readonly string[]): ToolName[] {
	if (stepNumber >= maxSteps - 1) return [];
	if (usedThisTurn.includes("plan_records")) return ["plan_records"];
	return [...TOOL_NAMES];
}

export function withAnswerGuard(model: LanguageModelV4, log: Log): LanguageModelV4 {
	const middleware: LanguageModelV4Middleware = {
		specificationVersion: "v4",
		wrapStream: async ({ doStream, params }) => {
			const result = await doStream();
			const toolsOffered = (params.tools?.length ?? 0) > 0;
			return { ...result, stream: result.stream.pipeThrough(answerGuard(toolsOffered, log)) };
		},
	};
	return wrapLanguageModel({ model, middleware });
}

function answerGuard(toolsOffered: boolean, log: Log): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
	let answered = false; // some text, or a tool call that will run
	let dropped = false;
	return new TransformStream({
		transform(part, controller) {
			const isToolPart = part.type === "tool-call" || part.type.startsWith("tool-input-");
			if (isToolPart && !toolsOffered) {
				dropped = true;
				return;
			}
			if (part.type === "tool-call" || (part.type === "text-delta" && part.delta.trim() !== "")) answered = true;
			if (part.type !== "finish") {
				controller.enqueue(part);
				return;
			}
			if (dropped) log({ event: "model_output_fixed", reason: "tool_call_without_tools" });
			if (!answered) {
				log({ event: "model_output_fixed", reason: "empty_answer" });
				const id = "no-answer";
				controller.enqueue({ type: "text-start", id });
				controller.enqueue({ type: "text-delta", id, delta: NO_ANSWER_MESSAGE });
				controller.enqueue({ type: "text-end", id });
			}
			// With its tool calls dropped, the step ends as a normal answer.
			controller.enqueue(dropped ? { ...part, finishReason: { ...part.finishReason, unified: "stop" } } : part);
		},
	});
}
