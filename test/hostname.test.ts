// Runs inside the Workers runtime, so the punycode conversion is the same
// URL implementation that production uses.
import { describe, expect, it } from "vitest";
import { isValidCnameTarget, validateHostname, type HostnameError } from "../src/hostname";

const label63 = "a".repeat(63);
// 63 + 1 + 63 + 1 + 63 + 1 + 61 = 253 characters
const name253 = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
const name254 = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(62)}`;

describe("accepted hostnames", () => {
	it.each([
		["shop.acme.com", "shop.acme.com"],
		["SHOP.Acme.COM", "shop.acme.com"], // lowercased
		["shop.acme.com.", "shop.acme.com"], // one trailing dot stripped
		["  shop.acme.com  ", "shop.acme.com"], // whitespace around it trimmed
		["www.acme.co.uk", "www.acme.co.uk"],
		["a-b.c-d.example.com", "a-b.c-d.example.com"],
		["123.acme.com", "123.acme.com"], // numeric labels are fine, except the last
		[`${label63}.acme.com`, `${label63}.acme.com`], // label at the 63 limit
		[name253, name253], // name at the 253 limit
		["bücher.example.com", "xn--bcher-kva.example.com"], // punycode
		["SHOP.MÜNCHEN.de", "shop.xn--mnchen-3ya.de"], // case-folded, then punycode
		["xn--bcher-kva.example.com", "xn--bcher-kva.example.com"], // already punycode
		["shop.acme.com。", "shop.acme.com"], // ideographic full stop as the trailing dot
		["shop.acme.com．", "shop.acme.com"], // full-width full stop as the trailing dot
		["bücher.example.com.", "xn--bcher-kva.example.com"], // trailing dot plus punycode
	])("%s -> %s", (input, expected) => {
		expect(validateHostname(input)).toEqual({ ok: true, hostname: expected });
	});
});

describe("rejected hostnames", () => {
	it.each<[string, HostnameError]>([
		["", "empty"],
		["   ", "empty"],
		["https://shop.acme.com", "url_or_path"],
		["shop.acme.com/login", "url_or_path"],
		["*.acme.com", "wildcard"],
		["shop.acme.com:8080", "port"],
		["1.2.3.4", "ip_address"],
		["127.1", "ip_address"],
		["0x7f.0.0.1", "ip_address"],
		["shop.acme.123", "ip_address"], // numeric top-level label
		["[::1]", "ip_address"],
		["2001:db8::1", "ip_address"],
		["１２７.0.0.1", "ip_address"], // full-width digits become 127.0.0.1
		["user@shop.acme.com", "invalid_characters"],
		["shop acme.com", "invalid_characters"],
		["sh_op.acme.com", "invalid_characters"],
		["shop%2e.acme.com", "invalid_characters"],
		["-shop.acme.com", "invalid_label"],
		["shop-.acme.com", "invalid_label"],
		["shop..acme.com", "invalid_label"],
		["shop.acme.com..", "invalid_label"], // only one trailing dot is stripped
		["shop.acme.com.。", "invalid_label"], // still only one, whatever kind of dot
		["shop.acme.com。。", "invalid_label"],
		[`${"a".repeat(64)}.acme.com`, "invalid_label"], // label over 63
		[name254, "too_long"],
		["x".repeat(1001), "too_long"],
		["localhost", "single_label"],
		["acme.com", "apex"],
		["ACME.COM.", "apex"],
		["bücher.de", "apex"], // apex after punycode
	])("%j -> %s", (input, expectedError) => {
		const result = validateHostname(input);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toBe(expectedError);
	});

	it("explains why an apex can't have a CNAME", () => {
		const result = validateHostname("acme.com");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.message).toMatch(/can't have a CNAME/);
	});

	it("never repeats the user's input in the message", () => {
		const result = validateHostname("<script>.acme.com");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.message).not.toContain("<script>");
	});
});

describe("isValidCnameTarget (our configured target, not user input)", () => {
	it.each([
		"edge.saas-demo.example",
		"saas-demo.example", // two labels: a CNAME may point TO an apex
		"xn--bcher-kva.example", // punycode
		"a.b.c.d.example",
		name253,
	])("accepts %s", (name) => {
		expect(isValidCnameTarget(name)).toBe(true);
	});

	it.each([
		"",
		"localhost", // one label
		"Edge.saas-demo.example", // not lowercase (callers normalize first)
		"edge.saas-demo.example.", // trailing dot (callers normalize first)
		"edge..saas-demo.example", // empty label
		"-edge.saas-demo.example",
		"edge_1.saas-demo.example",
		"bücher.example", // not punycode
		"192.0.2.1", // an IP address, not a name
		"edge.saas-demo.123",
		name254,
	])("refuses %j", (name) => {
		expect(isValidCnameTarget(name)).toBe(false);
	});
});
