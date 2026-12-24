// Page shell: get a session first, then connect. The WebSocket and the chat history
// request both need the session cookie, so nothing connects until POST /api/session
// has answered 204.
import { Suspense, useEffect, useState } from "react";
import { Notice } from "./components";
import { startSession, type SessionResult } from "./connection";
import { Workspace } from "./Workspace";

export function App() {
	const [session, setSession] = useState<SessionResult | null>(null);

	useEffect(() => {
		let cancelled = false;
		void startSession((input, init) => fetch(input, init)).then((result) => {
			if (!cancelled) setSession(result);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	return (
		<main>
			<h1>Custom hostname onboarding</h1>
			<p className="muted">
				Connect your own hostname to the demo SaaS: plan two DNS records, create them at your DNS provider, and check
				them here. Status changes only after a real DNS check.
			</p>
			{session === null ? (
				<Notice tone="info">Starting a session…</Notice>
			) : !session.ok ? (
				<Notice tone="error">{session.message}</Notice>
			) : (
				// useAgentChat loads the saved chat history before its first render.
				<Suspense fallback={<Notice tone="info">Loading the conversation…</Notice>}>
					<Workspace />
				</Suspense>
			)}
		</main>
	);
}
