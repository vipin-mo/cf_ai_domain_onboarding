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

// The agent's identity (its name, which is the session id) changed on reconnect: the
// one reconnect got a new session, so the chat and panel on screen belong to the old
// one. The page reloads once to show the new session's own state. The time of that
// reload is kept in sessionStorage (it survives a reload, per tab); another identity
// change within IDENTITY_RELOAD_WINDOW_MS shows "Connection lost" instead, so a server
// that keeps changing the identity can't cause a reload loop. If the storage can't be
// read or written, the page doesn't reload (it can't prove there's no loop).
export const IDENTITY_RELOAD_KEY = "identity-reload-at";
export const IDENTITY_RELOAD_WINDOW_MS = 10 * 60_000;

export type IdentityChangeAction = "reload" | "give_up";
type SmallStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

export function onIdentityChange(now: number, storage: SmallStorage | null): IdentityChangeAction {
	if (!storage) return "give_up";
	try {
		const stored = storage.getItem(IDENTITY_RELOAD_KEY);
		const last = stored === null ? Number.NaN : Number(stored); // no record or garbage: NaN
		// Recent reload: don't reload again. A time in the future (clock changed) counts as recent.
		if (Number.isFinite(last) && now - last < IDENTITY_RELOAD_WINDOW_MS) return "give_up";
		storage.setItem(IDENTITY_RELOAD_KEY, String(now));
		return "reload";
	} catch {
		return "give_up";
	}
}

