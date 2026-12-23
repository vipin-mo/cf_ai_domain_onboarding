// Runs before every test file. Tests run in the same isolate as the Worker,
// so these guards also apply to Worker and Durable Object code.
import { env } from "cloudflare:workers";
import { beforeEach, vi } from "vitest";

beforeEach(() => {
	// No real network: any fetch() a test has not replaced fails loudly.
	// DNS code receives a fake fetch function from its tests instead.
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = input instanceof Request ? input.url : String(input);
		throw new Error(`Unexpected real fetch in tests: ${url}`);
	});

	// No real Workers AI: any model call a test has not mocked fails loudly.
	if (env.AI) {
		vi.spyOn(env.AI, "run").mockRejectedValue(
			new Error("Unexpected real Workers AI call in tests"),
		);
	}
});
