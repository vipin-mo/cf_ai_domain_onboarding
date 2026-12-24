// A fake DNS-over-HTTPS server for tests. For each hostname: an optional CNAME value,
// an optional TXT value at _saas-verify.<hostname>, an SOA (apex: true, meaning a root
// domain), or SERVFAIL. Names not listed exist but have no records.
import type { DohFetch } from "../src/dns";

export type World = Record<string, { cname?: string; txt?: string; apex?: boolean; servfail?: boolean }>;

export function fakeDns(world: World, onQuery?: () => void): DohFetch {
	return async (request) => {
		onQuery?.();
		const url = new URL(request.url);
		const name = url.searchParams.get("name")!;
		const type = url.searchParams.get("type")!;
		const entry = world[name.replace(/^_saas-verify\./, "")];
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), { headers: { "content-type": "application/dns-json" } });
		if (entry?.servfail) return json({ Status: 2 });
		if (type === "SOA") {
			if (!entry?.apex || name.startsWith("_saas-verify.")) return json({ Status: 0 });
			const soa = `ns1.${name}. admin.${name}. 1 7200 3600 1209600 300`;
			return json({ Status: 0, Answer: [{ name: `${name}.`, type: 6, TTL: 60, data: soa }] });
		}
		const data =
			type === "CNAME" && entry?.cname
				? `${entry.cname}.`
				: type === "TXT" && name.startsWith("_saas-verify.") && entry?.txt
					? `"${entry.txt}"`
					: null;
		if (data === null) return json({ Status: 0 });
		return json({ Status: 0, Answer: [{ name, type: type === "CNAME" ? 5 : 16, TTL: 60, data }] });
	};
}
