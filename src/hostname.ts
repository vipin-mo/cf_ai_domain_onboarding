// Hostname validation. Pure code: no network, no DNS lookups.
// Every hostname is checked here before any DNS query or storage.
// (The deeper apex check, an SOA lookup, lives in the DNS module.)

export type HostnameError =
	| "empty"
	| "too_long"
	| "url_or_path"
	| "wildcard"
	| "port"
	| "ip_address"
	| "invalid_characters"
	| "invalid_label"
	| "single_label"
	| "apex";

export type HostnameResult =
	| { ok: true; hostname: string }
	| { ok: false; error: HostnameError; message: string };

// Plain-text messages shown in chat. They never repeat the user's input.
export const HOSTNAME_ERROR_MESSAGES: Record<HostnameError, string> = {
	empty: "Please enter a hostname, for example shop.acme.com.",
	too_long: "That hostname is too long (DNS allows at most 253 characters).",
	url_or_path:
		"Please enter only the hostname, without https:// or a path. For example: shop.acme.com.",
	wildcard: "Wildcard hostnames (*.acme.com) aren't supported. Enter one specific hostname.",
	port: "Please leave out the port number. Enter only the hostname, for example shop.acme.com.",
	ip_address: "That looks like an IP address. Enter a hostname instead, for example shop.acme.com.",
	invalid_characters:
		"Hostnames can only contain letters, digits, hyphens and dots, for example shop.acme.com.",
	invalid_label:
		"Each part of a hostname must be 1 to 63 letters, digits or hyphens, and can't start or end with a hyphen.",
	single_label: "That isn't a full hostname. Enter something like shop.acme.com.",
	apex:
		"That looks like a root domain (like acme.com). A root domain can't have a CNAME record, " +
		"because the zone's own records (SOA, NS) live there. Use a subdomain such as shop.acme.com or www.acme.com.",
};

const MAX_HOSTNAME_LENGTH = 253; // RFC 1035, in the ASCII (punycode) form
const MAX_INPUT_LENGTH = 1000; // refuse to process anything absurdly long
// 1-63 letters/digits/hyphens, not starting or ending with a hyphen.
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// ASCII characters allowed anywhere in a hostname (non-ASCII is handled by punycode).
const ALLOWED_ASCII = /^[a-z0-9.-]$/;
// A numeric (or hex-looking) last label is never a real top-level domain: it means an
// IPv4 address, including odd forms such as 0x7f.1 or 127.1.
const NUMERIC_LAST_LABEL = /^(?:\d+|0x[0-9a-f]*)$/;

function fail(error: HostnameError): HostnameResult {
	return { ok: false, error, message: HOSTNAME_ERROR_MESSAGES[error] };
}

export function validateHostname(input: string): HostnameResult {
	if (input.length > MAX_INPUT_LENGTH) return fail("too_long");
	let host = input.trim();
	if (host === "") return fail("empty");

	// Specific shapes first, so the user gets a helpful message.
	if (host.includes("/")) return fail("url_or_path");
	if (host.includes("*")) return fail("wildcard");
	if (host.includes("[") || host.includes("]")) return fail("ip_address"); // [::1]
	const colons = host.split(":").length - 1;
	if (colons > 1) return fail("ip_address"); // IPv6 such as 2001:db8::1
	if (colons === 1) return fail("port"); // shop.acme.com:8080

	host = host.toLowerCase();

	for (const ch of host) {
		const isAscii = ch.charCodeAt(0) < 128;
		if (isAscii && !ALLOWED_ASCII.test(ch)) return fail("invalid_characters");
	}

	// International names: convert to punycode (bücher -> xn--bcher-kva).
	// The runtime's URL parser implements the standard conversion (IDNA/UTS 46).
	// Characters that could change the meaning of the URL (/ : @ * [ ]) were rejected above.
	if (/[^\x00-\x7f]/.test(host)) {
		try {
			host = new URL(`http://${host}`).hostname;
		} catch {
			return fail("invalid_characters");
		}
		// The conversion can produce something that isn't a plain hostname
		// (for example full-width digits become an IPv4 address); checkAsciiHostname
		// below checks the converted form again.
	}

	// Strip exactly one trailing dot. This runs after the conversion because
	// non-ASCII full stops (。．｡) only become "." during it.
	if (host.endsWith(".")) host = host.slice(0, -1);

	return checkAsciiHostname(host);
}

function checkAsciiHostname(host: string): HostnameResult {
	if (host.length > MAX_HOSTNAME_LENGTH) return fail("too_long");
	const labels = host.split(".");
	if (NUMERIC_LAST_LABEL.test(labels[labels.length - 1] ?? "")) return fail("ip_address");
	if (!labels.every((label) => LABEL.test(label))) return fail("invalid_label");
	if (labels.length === 1) return fail("single_label");
	// Two labels (acme.com) is always a root domain or a public suffix.
	// Deeper roots like acme.co.uk are caught later by an SOA lookup.
	if (labels.length === 2) return fail("apex");
	return { ok: true, hostname: host };
}

// A CNAME target: our own configured value (SAAS_CNAME_TARGET), not user input.
// It must already be canonical: lowercase ASCII (punycode), no trailing dot, valid
// labels, at most 253 characters, not an IP address, at least two labels.
// Unlike customer hostnames, two labels (an apex such as saas-demo.example) are fine:
// a CNAME can't sit AT an apex, but it can point TO one.
export function isValidCnameTarget(name: string): boolean {
	if (name.length === 0 || name.length > MAX_HOSTNAME_LENGTH) return false;
	const labels = name.split(".");
	if (labels.length < 2) return false;
	if (NUMERIC_LAST_LABEL.test(labels[labels.length - 1] ?? "")) return false;
	return labels.every((label) => LABEL.test(label));
}
