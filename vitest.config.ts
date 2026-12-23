import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		agents(),
		cloudflareTest({
			// No remote proxy session: tests must never reach real Workers AI.
			remoteBindings: false,
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				// An obviously fake value, used only in tests. Overrides .dev.vars, so tests
				// never use the real local secret. 48 characters (the code requires 32+).
				bindings: { SESSION_SECRET: "test-only-fake-session-secret-".padEnd(48, "x") },
			},
		}),
	],
	test: {
		setupFiles: ["./test/setup.ts"],
	},
});
