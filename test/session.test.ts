// Unit tests for the signed session cookie.
import { describe, expect, it, vi } from "vitest";
import {
	SESSION_COOKIE_NAME,
	SESSION_TTL_SECONDS,
	createSession,
	readSecret,
	verifySession,
} from "../src/session";

// Obviously fake, low-entropy test secrets.
const SECRET = "unit-test-fake-secret-".padEnd(48, "x");
const OTHER_SECRET = "unit-test-other-fake-secret-".padEnd(48, "y");
const NOW = 1_800_000_000; // a fixed Unix time, in seconds

// "__Host-sid=<value>; Max-Age=...; ..." -> "__Host-sid=<value>" (what a browser sends back)
const cookiePair = (setCookie: string) => setCookie.split(";")[0]!;
const valueOf = (setCookie: string) => cookiePair(setCookie).slice(SESSION_COOKIE_NAME.length + 1);
const asCookie = (value: string) => `${SESSION_COOKIE_NAME}=${value}`;

async function fresh() {
	const { session, setCookie } = await createSession(SECRET, NOW);
	const [version, id, expiry, signature] = valueOf(setCookie).split(".") as [string, string, string, string];
	return { session, setCookie, version, id, expiry, signature };
}

describe("createSession", () => {
	it("sets a __Host- cookie that is HttpOnly, Secure, SameSite=Strict, Path=/ with no Domain", async () => {
		const { setCookie } = await fresh();
		const attributes = setCookie.split(";").slice(1).map((a) => a.trim());
		expect(cookiePair(setCookie).startsWith("__Host-sid=v1.")).toBe(true);
		expect(attributes).toEqual(
			expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Strict", "Path=/", `Max-Age=${SESSION_TTL_SECONDS}`]),
		);
		expect(setCookie.toLowerCase()).not.toContain("domain=");
	});

	it("puts the expiry (7 days) inside the signed value, not only in Max-Age", async () => {
		const { session, version, id, expiry } = await fresh();
		expect(SESSION_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
		expect(version).toBe("v1");
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		expect(Number(expiry)).toBe(NOW + SESSION_TTL_SECONDS);
		expect(session).toEqual({ id, expiresAt: NOW + SESSION_TTL_SECONDS });
	});

	it("gives every session a different random id", async () => {
		const a = await createSession(SECRET, NOW);
		const b = await createSession(SECRET, NOW);
		expect(a.session.id).not.toBe(b.session.id);
	});
});

describe("verifySession", () => {
	it("accepts a cookie it created, until the signed expiry", async () => {
		const { setCookie, session } = await fresh();
		expect(await verifySession(cookiePair(setCookie), SECRET, NOW + 1)).toEqual(session);
		expect(await verifySession(cookiePair(setCookie), SECRET, session.expiresAt - 1)).toEqual(session);
	});

	it("refuses it from the signed expiry on, whatever the browser does with Max-Age", async () => {
		const { setCookie, session } = await fresh();
		expect(await verifySession(cookiePair(setCookie), SECRET, session.expiresAt)).toBeNull();
		expect(await verifySession(cookiePair(setCookie), SECRET, session.expiresAt + 3600)).toBeNull();
	});

	it("refuses an expiry edited to a later time (the signature covers it)", async () => {
		const { id, expiry, signature, session } = await fresh();
		const extended = asCookie(`v1.${id}.${Number(expiry) + 365 * 86400}.${signature}`);
		expect(await verifySession(extended, SECRET, session.expiresAt + 10)).toBeNull();
		expect(await verifySession(extended, SECRET, NOW + 1)).toBeNull(); // even before the real expiry
	});

	it("refuses an edited session id (someone trying to reach another agent)", async () => {
		const { expiry, signature } = await fresh();
		const otherId = "f".repeat(32);
		expect(await verifySession(asCookie(`v1.${otherId}.${expiry}.${signature}`), SECRET, NOW + 1)).toBeNull();
	});

	it("refuses an edited signature", async () => {
		const { id, expiry, signature } = await fresh();
		const flipped = signature.slice(0, 10) + (signature[10] === "A" ? "B" : "A") + signature.slice(11);
		expect(await verifySession(asCookie(`v1.${id}.${expiry}.${flipped}`), SECRET, NOW + 1)).toBeNull();
	});

	it("refuses a second spelling of the same signature (spare bits in the last character)", async () => {
		const { id, expiry, signature } = await fresh();
		// Allowed last characters encode xxxx00; adding 1 sets a spare bit but decodes to the same bytes.
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const last = alphabet.indexOf(signature.at(-1)!);
		const respelled = signature.slice(0, -1) + alphabet[last + 1];
		expect(await verifySession(asCookie(`v1.${id}.${expiry}.${respelled}`), SECRET, NOW + 1)).toBeNull();
	});

	it("refuses a cookie signed with another secret", async () => {
		const { setCookie } = await createSession(OTHER_SECRET, NOW);
		expect(await verifySession(cookiePair(setCookie), SECRET, NOW + 1)).toBeNull();
	});

	it.each([
		["no Cookie header", null],
		["an empty header", ""],
		["only other cookies", "theme=dark; lang=en"],
		["an empty value", "__Host-sid="],
		["garbage", "__Host-sid=hello"],
		["another version", "__Host-sid=v2.0123456789abcdef0123456789abcdef.1800604800.x"],
		["a similar name", "sid=v1.abc"],
	])("refuses %s", async (_label, header) => {
		expect(await verifySession(header, SECRET, NOW + 1)).toBeNull();
	});

	it("finds the cookie among others", async () => {
		const { setCookie, session } = await fresh();
		const header = `theme=dark; ${cookiePair(setCookie)}; lang=en`;
		expect(await verifySession(header, SECRET, NOW + 1)).toEqual(session);
	});

	it("checks the signature with crypto.subtle.verify (HMAC), not a string comparison", async () => {
		const { setCookie } = await fresh();
		const verify = vi.spyOn(crypto.subtle, "verify");
		await verifySession(cookiePair(setCookie), SECRET, NOW + 1);
		expect(verify).toHaveBeenCalledTimes(1);
		expect(verify.mock.calls[0]![0]).toBe("HMAC");
		verify.mockRestore();
	});
});

describe("readSecret (fail closed)", () => {
	it.each([
		["missing", undefined],
		["empty", ""],
		["not a string", 12345],
		["shorter than 32 characters", "x".repeat(31)],
	])("returns null when the secret is %s", (_label, value) => {
		expect(readSecret({ SESSION_SECRET: value })).toBeNull();
	});

	it("returns a secret of 32 or more characters", () => {
		expect(readSecret({ SESSION_SECRET: "x".repeat(32) })).toBe("x".repeat(32));
	});
});
