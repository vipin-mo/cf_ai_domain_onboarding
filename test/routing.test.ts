// Routing and session tests through the real Worker and the real agent Durable Object.
/// <reference types="vite/client" />
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AGENT_PATH, handleRequest } from "../src/server";
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, createSession, nowSeconds } from "../src/session";

const BASE = "https://example.com";
// Tests run with ALLOWED_ORIGINS pinned in vitest.config.ts to both origins, as in local dev.
const ORIGIN = "http://localhost:5173"; // the dev server (.dev.vars locally, not in production)
const DEPLOYED = "https://cf-ai-domain-onboarding.vipin-818.workers.dev"; // the live site (wrangler.jsonc)

// A real session signed with the test secret; returns what a browser would send back.
async function login(now?: number) {
	const { session, setCookie } = await createSession(env.SESSION_SECRET, now);
	return { id: session.id, cookie: setCookie.split(";")[0]! };
}

function post(path: string, headers: Record<string, string> = {}) {
	return new Request(`${BASE}${path}`, { method: "POST", headers });
}
function socket(path: string, headers: Record<string, string> = {}) {
	return new Request(`${BASE}${path}`, { headers: { upgrade: "websocket", ...headers } });
}

// Opens the WebSocket and returns the instance name the agent reports about itself.
async function agentNameOf(response: Response): Promise<string> {
	expect(response.status).toBe(101);
	const ws = response.webSocket!;
	ws.accept();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no identity message")), 2_000);
		ws.addEventListener("message", (event) => {
			const message = JSON.parse(String(event.data)) as { type?: string; name?: string };
			if (message.type === "cf_agent_identity") {
				clearTimeout(timer);
				ws.close(1000, "done");
				resolve(message.name!);
			}
		});
	});
}

// An env whose Durable Object namespaces record any use, to prove nothing was created or woken.
function envWithTraps(overrides: Partial<Record<keyof Env, unknown>> = {}) {
	const touched: string[] = [];
	const trap = (label: string) =>
		new Proxy(
			{},
			{
				get(_target, property) {
					touched.push(`${label}.${String(property)}`);
					return undefined;
				},
			},
		);
	const testEnv = { ...env, DomainAgent: trap("DomainAgent"), UsageLimiter: trap("UsageLimiter"), ...overrides };
	return { testEnv: testEnv as unknown as Env, touched };
}

it("tests use the fake secret from vitest.config.ts, not the real one in .dev.vars", () => {
	// Compared as a boolean so a failure can never print a secret.
	expect(env.SESSION_SECRET === "test-only-fake-session-secret-".padEnd(48, "x")).toBe(true);
});

describe("POST /api/session", () => {
	it("creates a session when there is no cookie", async () => {
		const response = await exports.default.fetch(post("/api/session", { origin: ORIGIN }));
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		const setCookie = response.headers.get("set-cookie")!;
		expect(setCookie).toMatch(/^__Host-sid=v1\.[0-9a-f]{32}\.\d+\.[\w-]{43};/);
		for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", `Max-Age=${SESSION_TTL_SECONDS}`]) {
			expect(setCookie).toContain(attribute);
		}
	});

	it("keeps a valid session (no new cookie)", async () => {
		const { cookie } = await login();
		const response = await exports.default.fetch(post("/api/session", { origin: ORIGIN, cookie }));
		expect(response.status).toBe(204);
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it("answers a missing, tampered or expired cookie the same way: a new session, no reason", async () => {
		const valid = await login();
		const expired = await login(nowSeconds() - SESSION_TTL_SECONDS - 60);
		const [, id, expiry, signature] = valid.cookie.slice(SESSION_COOKIE_NAME.length + 1).split(".");
		const cases = {
			missing: undefined,
			garbage: `${SESSION_COOKIE_NAME}=nonsense`,
			tamperedId: `${SESSION_COOKIE_NAME}=v1.${"f".repeat(32)}.${expiry}.${signature}`,
			extendedExpiry: `${SESSION_COOKIE_NAME}=v1.${id}.${Number(expiry) + 86400}.${signature}`,
			expired: expired.cookie,
		};
		const shapes = [];
		for (const [label, cookie] of Object.entries(cases)) {
			const headers: Record<string, string> = { origin: ORIGIN };
			if (cookie) headers.cookie = cookie;
			const response = await exports.default.fetch(post("/api/session", headers));
			const setCookie = response.headers.get("set-cookie") ?? "";
			expect(setCookie, label).toMatch(/^__Host-sid=v1\./);
			expect(setCookie, label).not.toContain(id!); // a brand-new session, not the old one
			shapes.push({ status: response.status, body: await response.text(), headers: [...response.headers.keys()].sort() });
		}
		// Identical responses: nothing reveals which problem the cookie had.
		for (const shape of shapes) expect(shape).toEqual(shapes[0]);
		expect(shapes[0]!.status).toBe(204);
		expect(shapes[0]!.body).toBe("");
	});

	it("only accepts POST", async () => {
		const response = await exports.default.fetch(new Request(`${BASE}/api/session`, { headers: { origin: ORIGIN } }));
		expect(response.status).toBe(405);
	});

	it.each([
		["no Origin", {}],
		["another site's Origin", { origin: "https://evil.example" }],
	])("refuses %s", async (_label, headers) => {
		const response = await exports.default.fetch(post("/api/session", headers));
		expect(response.status).toBe(403);
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it.each([
		["missing", undefined],
		["too short", "x".repeat(31)],
	])("fails closed when SESSION_SECRET is %s: 503 and no cookie", async (_label, secret) => {
		const { testEnv } = envWithTraps({ SESSION_SECRET: secret });
		const response = await handleRequest(post("/api/session", { origin: ORIGIN }), testEnv);
		expect(response.status).toBe(503);
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it("is rate limited per IP", async () => {
		const { testEnv } = envWithTraps({ IP_RATE_LIMITER: { limit: async () => ({ success: false }) } });
		const response = await handleRequest(post("/api/session", { origin: ORIGIN }), testEnv);
		expect(response.status).toBe(429);
		expect(response.headers.get("set-cookie")).toBeNull();
	});
});

describe(`${AGENT_PATH}: the agent comes only from the verified session`, () => {
	it("connects a WebSocket to the agent named after the session", async () => {
		const a = await login();
		const response = await exports.default.fetch(socket(AGENT_PATH, { origin: ORIGIN, cookie: a.cookie }));
		expect(await agentNameOf(response)).toBe(a.id);
	});

	it("user A can't reach user B's agent by changing the URL or headers", async () => {
		const a = await login();
		const b = await login();
		const asA = { origin: ORIGIN, cookie: a.cookie };

		// Every attempt to name B's agent still reaches A's own agent...
		for (const [path, extra] of [
			[`${AGENT_PATH}/${b.id}`, {}],
			[`${AGENT_PATH}?name=${b.id}`, {}],
			[`${AGENT_PATH}/${b.id}?_pk=${b.id}`, {}],
			[AGENT_PATH, { "x-partykit-room": b.id }],
			[AGENT_PATH, { "x-partykit-namespace": "domain-agent", "x-partykit-room": b.id }],
		] as const) {
			const response = await exports.default.fetch(socket(path, { ...asA, ...extra }));
			expect(await agentNameOf(response), path).toBe(a.id);
		}
		// ...the SDK's usual URL shape doesn't exist at all...
		const direct = await exports.default.fetch(socket(`/agents/domain-agent/${b.id}`, asA));
		expect(direct.status).toBe(404);
		// ...and only B's own cookie reaches B's agent.
		const asB = await exports.default.fetch(socket(AGENT_PATH, { origin: ORIGIN, cookie: b.cookie }));
		expect(await agentNameOf(asB)).toBe(b.id);
	});

	it("serves the chat history over HTTP to the session's agent", async () => {
		const a = await login();
		const response = await exports.default.fetch(
			new Request(`${BASE}${AGENT_PATH}/get-messages`, { headers: { cookie: a.cookie } }),
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual([]);
	});

	it.each([
		["missing", () => Promise.resolve(undefined)],
		["tampered", async () => (await login()).cookie.replace(/\.(\d+)\./, (_m, e) => `.${Number(e) + 1}.`)],
		["expired", async () => (await login(nowSeconds() - SESSION_TTL_SECONDS - 60)).cookie],
	])("%s cookie: 401 with no body or reason, and no agent is created", async (_label, makeCookie) => {
		const cookie = await makeCookie();
		const { testEnv, touched } = envWithTraps();
		for (const request of [
			socket(AGENT_PATH, { origin: ORIGIN, ...(cookie ? { cookie } : {}) }),
			new Request(`${BASE}${AGENT_PATH}/get-messages`, { headers: cookie ? { cookie } : {} }),
		]) {
			const response = await handleRequest(request, testEnv);
			expect(response.status).toBe(401);
			expect(await response.text()).toBe("");
			expect(response.headers.get("set-cookie")).toBeNull(); // sessions are only made by /api/session
			expect(response.headers.get("www-authenticate")).toBeNull();
		}
		expect(touched).toEqual([]);
	});

	it("fails closed without SESSION_SECRET: 503, no agent touched", async () => {
		const a = await login();
		const { testEnv, touched } = envWithTraps({ SESSION_SECRET: undefined });
		const response = await handleRequest(socket(AGENT_PATH, { origin: ORIGIN, cookie: a.cookie }), testEnv);
		expect(response.status).toBe(503);
		expect(touched).toEqual([]);
	});

	it("is rate limited per IP before any agent is touched", async () => {
		const a = await login();
		const { testEnv, touched } = envWithTraps({ IP_RATE_LIMITER: { limit: async () => ({ success: false }) } });
		const response = await handleRequest(socket(AGENT_PATH, { origin: ORIGIN, cookie: a.cookie }), testEnv);
		expect(response.status).toBe(429);
		expect(touched).toEqual([]);
	});
});

describe(`${AGENT_PATH} checks Origin`, () => {
	it.each([
		["no Origin", undefined],
		["another site", "https://evil.example"],
		["a sandboxed page (null)", "null"],
		["the right site with a trailing slash", `${ORIGIN}/`],
		["the right host on another scheme", "https://localhost:5173"],
		["the right host on another port", "http://localhost:5174"],
	])("refuses a WebSocket upgrade from %s, even with a valid cookie", async (_label, origin) => {
		const a = await login();
		const { testEnv, touched } = envWithTraps();
		const headers: Record<string, string> = { cookie: a.cookie };
		if (origin) headers.origin = origin;
		const response = await handleRequest(socket(AGENT_PATH, headers), testEnv);
		expect(response.status).toBe(403);
		expect(touched).toEqual([]);
	});

	it("accepts the allowed origin", async () => {
		const a = await login();
		const response = await exports.default.fetch(socket(AGENT_PATH, { origin: ORIGIN, cookie: a.cookie }));
		expect(response.status).toBe(101);
		await agentNameOf(response);
	});

	it("accepts the deployed site's origin (with two origins in the list)", async () => {
		const a = await login();
		const response = await exports.default.fetch(socket(AGENT_PATH, { origin: DEPLOYED, cookie: a.cookie }));
		expect(response.status).toBe(101);
		await agentNameOf(response);
		expect((await exports.default.fetch(post("/api/session", { origin: DEPLOYED }))).status).toBe(204);
	});

	it.each([
		["the deployed host over http", DEPLOYED.replace("https:", "http:")],
		["the deployed host as a prefix of another site", `${DEPLOYED}.evil.example`],
		["both allowed origins as one value", `${DEPLOYED},${ORIGIN}`],
		["another workers.dev site", "https://cf-ai-domain-onboarding.someone-else.workers.dev"],
	])("refuses a look-alike of the deployed origin: %s", async (_label, origin) => {
		const a = await login();
		const response = await exports.default.fetch(socket(AGENT_PATH, { origin, cookie: a.cookie }));
		expect(response.status).toBe(403);
		expect((await exports.default.fetch(post("/api/session", { origin }))).status).toBe(403);
	});

	it("refuses an HTTP request with another site's Origin", async () => {
		const a = await login();
		const response = await exports.default.fetch(
			new Request(`${BASE}${AGENT_PATH}/get-messages`, { headers: { cookie: a.cookie, origin: "https://evil.example" } }),
		);
		expect(response.status).toBe(403);
	});
});

describe("every other path is 404, even with a valid session", () => {
	it.each([
		"/agents/domain-agent/anything",
		"/agents/domain-agent/x/get-messages",
		"/agents/usage-limiter/global",
		"/agents/sessions",
		"/agents/session-x",
		"/agents/Session",
		"/agents",
		"/agents/",
		"/api/other",
		"/api/session/extra",
		"/",
	])("%s", async (path) => {
		const a = await login();
		const { testEnv, touched } = envWithTraps();
		for (const request of [
			socket(path, { origin: ORIGIN, cookie: a.cookie }),
			new Request(`${BASE}${path}`, { headers: { origin: ORIGIN, cookie: a.cookie } }),
			post(path, { origin: ORIGIN, cookie: a.cookie }),
		]) {
			const response = await handleRequest(request, testEnv);
			expect(response.status, `${request.method} ${path}`).toBe(404);
		}
		expect(touched).toEqual([]);
	});

	it("including the user's own agent under the SDK's default URL", async () => {
		const a = await login();
		const response = await exports.default.fetch(socket(`/agents/domain-agent/${a.id}`, { origin: ORIGIN, cookie: a.cookie }));
		expect(response.status).toBe(404);
	});
});

// The files themselves, read at transform time (?raw), since workerd can't read the disk.
describe("which origins each environment allows", () => {
	const wranglerConfig = import.meta.glob<string>("../wrangler.jsonc", { query: "?raw", import: "default", eager: true })["../wrangler.jsonc"]!;
	const devVarsExample = import.meta.glob<string>("../.dev.vars.example", { query: "?raw", import: "default", eager: true })["../.dev.vars.example"]!;

	it("production (wrangler.jsonc) allows only the deployed site", () => {
		const values = [...wranglerConfig.matchAll(/"ALLOWED_ORIGINS":\s*"([^"]*)"/g)].map((match) => match[1]);
		expect(values).toEqual([DEPLOYED]);
		expect(wranglerConfig).not.toMatch(/"ALLOWED_ORIGINS":\s*"[^"]*localhost/);
	});

	it("local dev (.dev.vars.example) adds the dev server", () => {
		expect(devVarsExample).toMatch(/^ALLOWED_ORIGINS=http:\/\/localhost:5173$/m);
	});
});
