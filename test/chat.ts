// A browser tab for end-to-end chat tests: a real session cookie and a real WebSocket
// through the Worker to the session's own DomainAgent. Used by agent.test.ts and
// evals.test.ts; each test file replaces the outside world through agentDeps itself.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { expect, vi } from "vitest";
import type { DomainAgent } from "../src/agent";
import { AGENT_PATH } from "../src/server";
import { createSession } from "../src/session";

const ORIGIN = "http://localhost:5173"; // in ALLOWED_ORIGINS (wrangler.jsonc)

type Chunk = { type: string; [key: string]: unknown };

// A browser tab: a session cookie and an open WebSocket to its own agent.
export async function openChat() {
	const { session, setCookie } = await createSession(env.SESSION_SECRET);
	const response = await exports.default.fetch(
		new Request(`https://example.com${AGENT_PATH}`, {
			headers: { upgrade: "websocket", origin: ORIGIN, cookie: setCookie.split(";")[0]! },
		}),
	);
	expect(response.status).toBe(101);
	const ws = response.webSocket!;
	ws.accept();
	const frames: Record<string, unknown>[] = [];
	ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));

	const agent = () => getAgentByName(env.DomainAgent, session.id);
	const inAgent = async <R>(fn: (agent: DomainAgent) => R | Promise<R>) =>
		runInDurableObject(await agent(), (instance: DomainAgent) => fn(instance));
	const stored = () => inAgent((instance) => structuredClone(instance.messages));

	// Sends a chat request with the given messages and waits until the reply is done.
	async function request(messages: unknown[]) {
		const id = crypto.randomUUID();
		const start = frames.length;
		ws.send(
			JSON.stringify({
				type: "cf_agent_use_chat_request",
				id,
				init: { method: "POST", body: JSON.stringify({ messages, trigger: "submit-message" }) },
			}),
		);
		await vi.waitFor(
			() => {
				if (!frames.slice(start).some((f) => f.type === "cf_agent_use_chat_response" && f.id === id && f.done)) {
					throw new Error("reply not finished");
				}
			},
			{ timeout: 5_000, interval: 10 },
		);
		const chunks = frames
			.slice(start)
			.filter((f) => f.type === "cf_agent_use_chat_response" && f.id === id && typeof f.body === "string" && f.body)
			.map((f) => {
				try {
					return JSON.parse(f.body as string) as Chunk;
				} catch {
					return { type: "raw-text", text: f.body } as Chunk;
				}
			});
		const history = await stored();
		const reply = history.at(-1)!;
		expect(reply.role).toBe("assistant");
		return { chunks, reply, replyText: textOf(reply), history };
	}

	// What the real client does: the stored history plus one new user message.
	async function say(text: string) {
		return request([...(await stored()), userMessage(text)]);
	}

	return { session, ws, say, request, stored, inAgent };
}

export function userMessage(text: string, id: string = crypto.randomUUID()): UIMessage {
	return { id, role: "user", parts: [{ type: "text", text }] };
}

export function textOf(message: UIMessage): string {
	return message.parts
		.filter((part) => part.type === "text")
		.map((part) => (part as { text: string }).text)
		.join("");
}

export function toolParts(message: UIMessage) {
	return message.parts.filter((part) => part.type.startsWith("tool-")) as unknown as {
		type: string;
		state: string;
		input: unknown;
		output: Record<string, unknown>;
	}[];
}
