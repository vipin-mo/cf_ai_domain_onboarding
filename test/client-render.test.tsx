/// <reference types="vite/client" />
// The page's components rendered to HTML (react-dom/server, already a dependency),
// plus a scan of the browser source.
//
// - Text from the model, a tool output or the agent's list ends up escaped
//   (&lt;script&gt;), never as markup.
// - src/client contains none of the ways to insert raw HTML or run strings as code,
//   never calls setState/setMessages/clearHistory, and only calls the four callables.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DomainCard, MessageBlocks } from "../src/client/components";
import { blocksFor } from "../src/client/view";
import type { DomainView } from "../src/client/wire";
import { LIMIT_MESSAGE, MODEL_ERROR_MESSAGE } from "../src/shared";

const ATTACK = `<img src=x onerror="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">x</a>`;

function render(parts: unknown[]) {
	return renderToStaticMarkup(<MessageBlocks blocks={blocksFor({ role: "assistant", parts })} />);
}

describe("rendered HTML", () => {
	it("model text with HTML is shown as text: escaped, no tags", () => {
		const html = render([{ type: "text", text: ATTACK }]);
		expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&lt;script&gt;");
		expect(html).not.toMatch(/<img|<script|<a /);
	});

	it("record values in the card are escaped too", () => {
		const html = render([
			{
				type: "tool-plan_records",
				state: "output-available",
				output: {
					ok: true,
					hostname: "shop.example.com",
					status: "pending",
					created: true,
					records: [{ type: "TXT", name: "_saas-verify.shop.example.com", value: ATTACK }],
				},
			},
		]);
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toMatch(/<img|<script|<a /);
		expect(html).toContain('<span class="badge badge-pending">Pending</span>');
	});

	it("the limit reply renders as an alert with the fixed text", () => {
		const html = render([{ type: "text", text: LIMIT_MESSAGE }]);
		expect(html).toBe(`<p class="notice notice-warning" role="alert">${LIMIT_MESSAGE}</p>`);
	});

	it("the error reply renders as an alert with its own fixed text", () => {
		const html = render([{ type: "text", text: MODEL_ERROR_MESSAGE }]);
		expect(html).toBe(`<p class="notice notice-error" role="alert">${MODEL_ERROR_MESSAGE.replace("couldn't", "couldn&#x27;t")}</p>`);
	});

	it("an unknown tool renders the fixed note and nothing from the call", () => {
		const html = render([{ type: "dynamic-tool", toolName: "<b>set_status</b>", state: "output-error", input: { status: "validated" } }]);
		expect(html).toContain("doesn&#x27;t exist. Nothing was run.");
		expect(html).not.toMatch(/set_status|validated/);
	});

	it("a domain card shows the agent's status and the Check now note as text", () => {
		const domain: DomainView = {
			hostname: "shop.example.com",
			status: "validated",
			records: [{ type: "CNAME", name: "shop.example.com", value: "edge.saas-demo.example" }],
			lastCheck: { outcome: "pass", cname: "pass", txt: "pass", at: 0 },
			autoRecheck: null,
		};
		const html = renderToStaticMarkup(
			<DomainCard domain={domain} note={ATTACK} disabled={false} onCheck={() => {}} onRemove={() => {}} />,
		);
		expect(html).toContain('<span class="badge badge-validated">Validated</span>');
		expect(html).toContain("Both records are correct.");
		expect(html).not.toMatch(/<img|<script|<a /);
	});
});

describe("the browser source", () => {
	// Vite reads the files at transform time (?raw), so this works inside workerd.
	const sources = import.meta.glob<string>("../src/client/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });

	it("covers the page's files", () => {
		const names = Object.keys(sources).map((path) => path.split("/").pop());
		expect(names).toEqual(expect.arrayContaining(["App.tsx", "Workspace.tsx", "components.tsx", "view.ts", "wire.ts", "main.tsx"]));
	});

	it("has no raw HTML or string-to-code paths", () => {
		const forbidden = [
			/dangerouslySetInnerHTML/,
			/\.innerHTML/,
			/\.outerHTML/,
			/insertAdjacentHTML/,
			/document\.write/,
			/\beval\s*\(/,
			/new\s+Function\b/,
			/srcdoc/i,
			/javascript:/i,
		];
		for (const [path, source] of Object.entries(sources)) {
			for (const pattern of forbidden) expect(source, `${path} matches ${pattern}`).not.toMatch(pattern);
		}
	});

	it("changes agent data only through the four callables", () => {
		const all = Object.values(sources).join("\n");
		expect(all).not.toMatch(/\.setState\s*\(/);
		expect(all).not.toMatch(/\bsetMessages\b/);
		expect(all).not.toMatch(/\bclearHistory\b/);
		const called = new Set([...all.matchAll(/\bcall\(\s*"(\w+)"/g)].map((m) => m[1]));
		expect([...called].sort()).toEqual(["addDomain", "checkNow", "listDomains", "removeDomain"]);
	});
});
