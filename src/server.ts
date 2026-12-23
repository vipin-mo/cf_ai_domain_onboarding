// Worker entry point. Step 2 skeleton: no routes yet.
// Agent routing (with session checks) is added in step 5, so until then
// no request can reach a Durable Object.
import { AIChatAgent } from "@cloudflare/ai-chat";
import { DurableObject } from "cloudflare:workers";

// The chat agent: one Durable Object per visitor. Filled in from step 7.
export class DomainAgent extends AIChatAgent<Env> {
	async onChatMessage() {
		// Placeholder: makes no model call.
		return new Response("The assistant is not built yet.");
	}
}

// Global daily model-call counter. Filled in at step 7.
export class UsageLimiter extends DurableObject<Env> {}

export default {
	async fetch(): Promise<Response> {
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
