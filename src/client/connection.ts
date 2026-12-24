// Session start and the reconnect rule. Pure, so it is tested without a browser.
//
// On load the page calls POST /api/session (which sets the HttpOnly cookie if it's
// missing, tampered or expired) and only then opens the WebSocket. The socket's own
// automatic retries are off (maxRetries: 0). When the socket closes, the page may
// reconnect once: it calls POST /api/session again (the cookie may have expired,
// which is why the server answered the upgrade with 401) and reconnects. After that
// one try, a later close shows "Connection lost" and a Reload button. The limit is
// per page load, so a server that keeps closing the socket can't cause a loop.

export const SESSION_PATH = "/api/session";

export type SessionResult = { ok: true } | { ok: false; message: string };

export const SESSION_MESSAGES = {
	rate_limited: "Too many requests from your network. Wait a minute, then reload the page.",
	failed: "Couldn't start a session. Reload the page to try again.",
	unreachable: "Couldn't reach the server. Check your connection, then reload the page.",
} as const;

export const CONNECTION_LOST = "Connection lost. Reload the page to continue.";

// Only what startSession sends (this file is also type-checked with Workers types,
// whose RequestInit has no `credentials`).
type SessionRequest = { method: "POST"; credentials: "same-origin" };
type Fetch = (input: string, init: SessionRequest) => Promise<Response>;

export async function startSession(fetchFn: Fetch): Promise<SessionResult> {
	let response: Response;
	try {
		// Same-origin request: the browser sends Origin (checked by the server) and
		// stores the Set-Cookie. The page never sees the cookie (HttpOnly).
		response = await fetchFn(SESSION_PATH, { method: "POST", credentials: "same-origin" });
	} catch {
		return { ok: false, message: SESSION_MESSAGES.unreachable };
	}
	if (response.status === 204) return { ok: true };
	if (response.status === 429) return { ok: false, message: SESSION_MESSAGES.rate_limited };
	return { ok: false, message: SESSION_MESSAGES.failed };
}

// Allows `max` reconnects for the life of the page (default one).
export function reconnectBudget(max = 1) {
	let used = 0;
	return {
		take(): boolean {
			if (used >= max) return false;
			used += 1;
			return true;
		},
		get used() {
			return used;
		},
	};
}

// What the page does when the socket closes. A close the page asked for itself
// (React unmounting the socket calls close(), which clears PartySocket's public
// `shouldReconnect` flag) is ignored and doesn't use the reconnect.
export type CloseAction = "reconnect" | "give_up" | "ignore";

export function onSocketClose(closedOnPurpose: boolean, budget: { take(): boolean }): CloseAction {
	if (closedOnPurpose) return "ignore";
	return budget.take() ? "reconnect" : "give_up";
}

export function wasClosedOnPurpose(event: { target?: unknown }): boolean {
	const target = event.target as { shouldReconnect?: unknown } | null | undefined;
	return target?.shouldReconnect === false;
}
