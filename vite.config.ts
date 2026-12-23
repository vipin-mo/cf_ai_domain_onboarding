import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		// Compiles the @callable() decorators used on the agent (Agents docs).
		agents(),
		// Builds the React UI in src/client.
		react(),
		// Runs the Worker in the real Workers runtime during `vite dev`
		// and builds it for `wrangler deploy`.
		cloudflare(),
	],
});
