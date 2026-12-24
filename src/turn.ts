// Rules for one chat turn. Found in Chrome: Llama calls another tool after every tool
// result. First "Please connect shop.example.com" ran plan_records, check_dns,
// get_status, check_dns and ended with no text; with a plan-only rule it still planned
// twice (a duplicate card) and called a tool it wasn't offered (an error card).
//
// 1. One tool round per turn (activeToolsFor, used in prepareStep): the first step is
//    offered all three tools; after any step that ran a tool, and on the last step, no
//    tools are offered, so the model has to answer in text. MAX_STEPS is 2 (agent.ts),
//    so the step cap enforces the same thing. Several calls in that one step still run
//    (oneToolCallPerMessage in agent.ts keeps Workers AI happy with them).
// 2. Every turn ends with text (withAnswerGuard, a stream middleware):
//    - a call to a tool that wasn't offered at that step is dropped before the SDK sees
//      it, so it never runs and isn't stored (no error card); it is logged;
//    - a step that ends with neither text nor a tool call gets NO_ANSWER_MESSAGE.
// The system prompt also says to check or read status only when asked, and to use
// tools in one step at most (agent.ts).
import type { LanguageModelV4, LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import type { Log } from "./model";

export const TOOL_NAMES = ["plan_records", "check_dns", "get_status"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const NO_ANSWER_MESSAGE = "Done. See the details above, and ask me if you need anything else.";

// stepNumber counts from 0; maxSteps is the turn's step limit.
export function activeToolsFor(stepNumber: number, maxSteps: number, usedThisTurn: readonly string[]): ToolName[] {
	if (stepNumber >= maxSteps - 1) return []; // last step: answer in text
	if (usedThisTurn.length > 0) return []; // the turn's one tool round has run
	return [...TOOL_NAMES];
}

export function withAnswerGuard(model: LanguageModelV4, log: Log): LanguageModelV4 {
	const middleware: LanguageModelV4Middleware = {
		specificationVersion: "v4",
		wrapStream: async ({ doStream, params }) => {
			const result = await doStream();
			const offered = new Set((params.tools ?? []).map((tool) => tool.name));
			return { ...result, stream: result.stream.pipeThrough(answerGuard(offered, log)) };
		},
	};
	return wrapLanguageModel({ model, middleware });
}

function answerGuard(offered: ReadonlySet<string>, log: Log): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
	let answered = false; // some text, or a tool call that will run
	let keptCalls = 0;
	let droppedCalls = 0;
	const droppedInputs = new Set<string>(); // ids of streamed tool inputs being dropped
	return new TransformStream({
		transform(part, controller) {
			// A tool call's input may stream first (tool-input-start/-delta/-end, by id).
			if (part.type === "tool-input-start" && !offered.has(part.toolName)) droppedInputs.add(part.id);
			if ((part.type === "tool-input-start" || part.type === "tool-input-delta" || part.type === "tool-input-end") && droppedInputs.has(part.id)) {
				return;
			}
			if (part.type === "tool-call") {
				if (!offered.has(part.toolName)) {
					droppedCalls++;
					// The name is logged only if it's one of ours (an invented one is model text).
					const tool = (TOOL_NAMES as readonly string[]).includes(part.toolName) ? part.toolName : "unknown";
					log({ event: "model_output_fixed", reason: "tool_not_offered", tool });
					return;
				}
				keptCalls++;
			}
			if (part.type === "tool-call" || (part.type === "text-delta" && part.delta.trim() !== "")) answered = true;
			if (part.type !== "finish") {
				controller.enqueue(part);
				return;
			}
			if (!answered) {
				log({ event: "model_output_fixed", reason: "empty_answer" });
				const id = "no-answer";
				controller.enqueue({ type: "text-start", id });
				controller.enqueue({ type: "text-delta", id, delta: NO_ANSWER_MESSAGE });
				controller.enqueue({ type: "text-end", id });
			}
			// With all its tool calls dropped, the step is recorded as a normal answer. (The SDK
			// decides on another step from the calls it saw, not from this reason.)
			const allDropped = droppedCalls > 0 && keptCalls === 0;
			controller.enqueue(allDropped ? { ...part, finishReason: { ...part.finishReason, unified: "stop" } } : part);
		},
	});
}
