// Signed session cookies.
//
// Cookie value: v1.<session id>.<expiry>.<signature>
//   - session id: 16 random bytes as 32 hex characters; it is also the agent's name
//   - expiry: Unix time in seconds; it's inside the signed part, so it can't be extended
//   - signature: HMAC-SHA256 over "v1.<id>.<expiry>" with SESSION_SECRET, base64url
//
// The signature is checked with crypto.subtle.verify, never by comparing strings.
// Any problem (missing, malformed, tampered, expired) gives the same answer, null,
// so nothing tells a client why its cookie was refused.

export const SESSION_COOKIE_NAME = "__Host-sid";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days, fixed (no renewal)
const VERSION = "v1";
// openssl rand -base64 32 gives 44 characters; refuse anything clearly too short.
const MIN_SECRET_LENGTH = 32;

// The whole cookie value, strictly. The signature is 32 bytes = 43 base64url characters;
// the last character only carries 4 bits, so only the 16 characters whose 2 spare bits
// are zero are allowed there. Otherwise two different strings would decode to the same
// signature, and "tampered" cookies could still verify.
const COOKIE_VALUE = /^v1\.([0-9a-f]{32})\.(\d{1,12})\.([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;

export interface Session {
	readonly id: string;
	readonly expiresAt: number; // Unix seconds
}

const encoder = new TextEncoder();

// Returns the secret, or null if it's missing or too short. Callers must then refuse
// to create or accept sessions (fail closed); there is no default secret.
export function readSecret(env: { SESSION_SECRET?: unknown }): string | null {
	const secret = env.SESSION_SECRET;
	return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

export function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

// A new session and the Set-Cookie header value that stores it.
export async function createSession(
	secret: string,
	now: number = nowSeconds(),
): Promise<{ session: Session; setCookie: string }> {
	const id = randomHex(16);
	const expiresAt = now + SESSION_TTL_SECONDS;
	const payload = `${VERSION}.${id}.${expiresAt}`;
	const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(payload));
	const value = `${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
	return { session: { id, expiresAt }, setCookie: sessionCookieHeader(value) };
}

// __Host- prefix: the browser only accepts it with Secure, Path=/ and no Domain,
// so a subdomain can't set or overwrite it.
// HttpOnly: page JavaScript can't read it. SameSite=Strict: other sites' pages
// can't make the browser send it. Max-Age matches the signed expiry.
function sessionCookieHeader(value: string): string {
	return `${SESSION_COOKIE_NAME}=${value}; Max-Age=${SESSION_TTL_SECONDS}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

// The session from a request's Cookie header, or null for any problem.
export async function verifySession(
	cookieHeader: string | null,
	secret: string,
	now: number = nowSeconds(),
): Promise<Session | null> {
	const value = readCookie(cookieHeader, SESSION_COOKIE_NAME);
	if (value === null) return null;
	const match = COOKIE_VALUE.exec(value);
	if (!match) return null;
	const [, id, expiry, signature] = match as unknown as [string, string, string, string];

	const valid = await crypto.subtle.verify(
		"HMAC",
		await hmacKey(secret),
		base64UrlDecode(signature),
		encoder.encode(`${VERSION}.${id}.${expiry}`),
	);
	if (!valid) return null;

	// Checked only after the signature, so this is the expiry we signed.
	const expiresAt = Number(expiry);
	if (expiresAt <= now) return null;
	return { id, expiresAt };
}

function hmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

// The value of the first cookie with this name, or null.
function readCookie(header: string | null, name: string): string | null {
	if (!header) return null;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
	}
	return null;
}

function randomHex(byteCount: number): string {
	const bytes = new Uint8Array(byteCount);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64UrlEncode(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

// Only called on strings that already matched COOKIE_VALUE, so atob can't fail.
function base64UrlDecode(text: string): Uint8Array {
	const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
	return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}
