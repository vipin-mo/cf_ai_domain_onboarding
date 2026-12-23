import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("answers 404 for a path that is not a route", async () => {
	const response = await exports.default.fetch("https://example.com/agents/domain-agent/x");
	expect(response.status).toBe(404);
});

it("blocks real network and real Workers AI calls", async () => {
	await expect(fetch("https://cloudflare-dns.com/dns-query")).rejects.toThrow(
		/Unexpected real fetch/,
	);
	await expect(
		env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { prompt: "hi" }),
	).rejects.toThrow(/Unexpected real Workers AI call/);
});
