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
				// ALLOWED_ORIGINS is pinned too, so tests don't depend on a local .dev.vars: the
				// deployed site (as in wrangler.jsonc) plus the dev server, as in local dev.
				bindings: {
					SESSION_SECRET: "test-only-fake-session-secret-".padEnd(48, "x"),
					ALLOWED_ORIGINS: "https://cf-ai-domain-onboarding.vipin-818.workers.dev,http://localhost:5173",
				},
			},
		}),
	],
	test: {
		setupFiles: ["./test/setup.ts"],
	},
});
