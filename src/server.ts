// Worker entry point.
//
// Routes (everything else is 404):
//   POST /api/session          returns the visitor's session, creating one if the cookie
//                              is missing, tampered or expired (the only place sessions are made)
//   /agents/session[/...]      the visitor's own agent, over WebSocket or HTTP
//
// Which agent a request reaches comes only from the verified session cookie, never
// from the URL or a header. The SDK's routeAgentRequest isn't used: it picks the
// Durable Object from the URL and would expose every Durable Object binding.
import { AIChatAgent } from "@cloudflare/ai-chat";
import { getAgentByName } from "agents";
import { DurableObject } from "cloudflare:workers";
import { createSession, readSecret, verifySession } from "./session";

// The chat agent: one Durable Object per visitor, named after the session id. Filled in from step 7.
export class DomainAgent extends AIChatAgent<Env> {
	async onChatMessage() {
		// Placeholder: makes no model call.
		return new Response("The assistant is not built yet.");
	}
}

// Global daily model-call counter. Filled in at step 7.
export class UsageLimiter extends DurableObject<Env> {}

export const AGENT_PATH = "/agents/session";

export default {
	fetch: (request, env) => handleRequest(request, env),
} satisfies ExportedHandler<Env>;

export async function handleRequest(request: Request, env: Env): Promise<Response> {
	const { pathname } = new URL(request.url);
	if (pathname === "/api/session") return handleSession(request, env);
	if (pathname === AGENT_PATH || pathname.startsWith(`${AGENT_PATH}/`)) return handleAgent(request, env);
	return empty(404);
}

async function handleSession(request: Request, env: Env): Promise<Response> {
	if (request.method !== "POST") return empty(405, { allow: "POST" });
	const secret = readSecret(env);
	if (!secret) return empty(503); // fail closed: no secret, no sessions
	// Browsers always send Origin on POST, so a missing one isn't a browser on our page.
	if (!isAllowedOrigin(request.headers.get("origin"), env)) return empty(403);
	if (!(await withinIpLimit(request, env))) return empty(429);

	const existing = await verifySession(request.headers.get("cookie"), secret);
	if (existing) return empty(204);
	// Missing, tampered or expired: a new session. The response is the same either
	// way, so it doesn't reveal what was wrong with the old cookie.
	const { setCookie } = await createSession(secret);
	return empty(204, { "set-cookie": setCookie });
}

async function handleAgent(request: Request, env: Env): Promise<Response> {
	const secret = readSecret(env);
	if (!secret) return empty(503);

	const isWebSocket = request.headers.get("upgrade")?.toLowerCase() === "websocket";
	const origin = request.headers.get("origin");
	if (isWebSocket) {
		// Browsers always send Origin on WebSocket upgrades. Checking it stops another
		// site's page from opening a socket to the agent (cross-site WebSocket hijacking).
		if (!isAllowedOrigin(origin, env)) return empty(403);
	} else if (origin !== null && !isAllowedOrigin(origin, env)) {
		// Same-origin GETs (the chat history) may come without Origin; a foreign one is refused.
		return empty(403);
	}
	if (!(await withinIpLimit(request, env))) return empty(429);

	const session = await verifySession(request.headers.get("cookie"), secret);
	// No valid session: 401 with no body or reason, and no agent is created or woken.
	// The browser gets a new session from POST /api/session and reconnects.
	if (!session) return empty(401);

	const agent = await getAgentByName(env.DomainAgent, session.id);
	// The agent doesn't need the cookie, so it isn't passed on.
	const headers = new Headers(request.headers);
	headers.delete("cookie");
	return agent.fetch(new Request(request, { headers }));
}

// Exact match against the comma-separated ALLOWED_ORIGINS variable.
function isAllowedOrigin(origin: string | null, env: Env): boolean {
	if (!origin) return false;
	return env.ALLOWED_ORIGINS.split(",")
		.map((allowed) => allowed.trim())
		.some((allowed) => allowed !== "" && allowed === origin);
}

// Per-IP limit on session and agent requests (approximate, per Cloudflare location).
// The IP is used only as the limiter key; it is never logged or stored.
async function withinIpLimit(request: Request, env: Env): Promise<boolean> {
	const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
	const { success } = await env.IP_RATE_LIMITER.limit({ key: ip });
	return success;
}

function empty(status: number, headers: Record<string, string> = {}): Response {
	return new Response(null, { status, headers: { "cache-control": "no-store", ...headers } });
}
