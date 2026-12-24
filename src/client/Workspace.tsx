// The connected page: one WebSocket to the visitor's agent, the chat, and the
// Domains panel. Rendered only after POST /api/session succeeded (see App.tsx).
//
// - The socket goes to /agents/session. The server picks the agent from the session
//   cookie, so the page never names an instance.
// - The connection is read-only for state: the page changes domains only through the
//   four callables (addDomain, checkNow, removeDomain, listDomains). It never sets
//   agent state or rewrites the chat transcript, and has no "clear history" button
//   (test/client-render.test.tsx checks the source for this).
// - The Domains panel shows what listDomains returns and what the agent broadcasts
//   ({"type":"domains"}), after wire.ts checks it.
// - Automatic socket retries are off. A close triggers at most one reconnect for the
//   life of the page (connection.ts); after that the page says to reload.
// - If that reconnect lands on a different agent (a new session), the page reloads
//   once, guarded against loops (onIdentityChange in connection.ts).
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { MAX_MESSAGE_CHARS } from "../shared";
import { DomainCard, MessageBlocks, Notice } from "./components";
import {
	CONNECTION_LOST,
	onIdentityChange,
	onSocketClose,
	reconnectBudget,
	startSession,
	wasClosedOnPurpose,
} from "./connection";
import { blocksFor } from "./view";
import {
	parseCheckResult,
	parseDomainList,
	parseDomainsBroadcast,
	parsePlanResult,
	parseRemoveResult,
	type DomainView,
} from "./wire";

const AGENT_BASE_PATH = "agents/session";
const UNREACHABLE = "Couldn't reach the assistant. Check the connection message at the top.";
const UNEXPECTED = "Unexpected reply from the assistant.";
const REPLY_FAILED = "The reply didn't finish. Try sending your message again.";

type Connection = { phase: "connecting" | "open" | "reconnecting" } | { phase: "lost"; message: string };
type Call = (method: string, args: unknown[]) => Promise<unknown>;

const browserFetch: Parameters<typeof startSession>[0] = (input, init) => fetch(input, init);

// sessionStorage can be missing or throw (e.g. storage blocked); then there's no reload.
function tabStorage(): Storage | null {
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
}

export function Workspace() {
	const [connection, setConnection] = useState<Connection>({ phase: "connecting" });
	const [domains, setDomains] = useState<DomainView[] | null>(null);
	const [budget] = useState(() => reconnectBudget());
	const reconnecting = useRef(false);
	const agentRef = useRef<{ call: Call; reconnect: () => void } | null>(null);

	const refreshDomains = () => {
		agentRef.current?.call("listDomains", []).then(
			(result: unknown) => {
				const list = parseDomainList(result);
				if (list) setDomains(list);
			},
			() => {}, // the close handler reports connection problems
		);
	};

	const agent = useAgent({
		agent: "DomainAgent", // required by the type; ignored with basePath
		basePath: AGENT_BASE_PATH,
		maxRetries: 0,
		onOpen: () => {
			setConnection({ phase: "open" });
			refreshDomains();
		},
		onClose: (event: CloseEvent) => {
			if (reconnecting.current) return;
			const action = onSocketClose(wasClosedOnPurpose(event), budget);
			if (action === "ignore") return;
			if (action === "give_up") {
				setConnection({ phase: "lost", message: CONNECTION_LOST });
				return;
			}
			// The one reconnect: refresh the session first (an expired cookie is the
			// usual reason the server refused the socket), then open a new socket.
			reconnecting.current = true;
			setConnection({ phase: "reconnecting" });
			void startSession(browserFetch).then((session) => {
				reconnecting.current = false;
				if (!session.ok) {
					setConnection({ phase: "lost", message: session.message });
					return;
				}
				agentRef.current?.reconnect();
			});
		},
		// Names aren't logged or shown: they are session ids.
		onIdentityChange: () => {
			if (onIdentityChange(Date.now(), tabStorage()) === "reload") window.location.reload();
			else setConnection({ phase: "lost", message: CONNECTION_LOST });
		},
		onMessage: (message: MessageEvent) => {
			const list = parseDomainsBroadcast(message.data);
			if (list) setDomains(list);
		},
	});
	agentRef.current = agent;

	const { messages, sendMessage, status, error } = useAgentChat({ agent });
	const open = connection.phase === "open";
	const call: Call = (method, args) => agent.call(method, args);

	return (
		<>
			<ConnectionBanner connection={connection} />
			<div className="layout">
				<section className="chat" aria-label="Chat">
					<h2>Assistant</h2>
					<div className="messages">
						{messages.length === 0 ? (
							<p className="muted">Ask me to connect a hostname, for example "Connect shop.example.com".</p>
						) : null}
						{messages.map((m) => (
							<div key={m.id} className={`msg msg-${m.role === "user" ? "user" : "assistant"}`}>
								<MessageBlocks blocks={blocksFor(m)} />
							</div>
						))}
						{status === "submitted" ? <p className="muted">Thinking…</p> : null}
						{error ? <Notice tone="error">{REPLY_FAILED}</Notice> : null}
					</div>
					<ChatInput
						disabled={!open || status === "submitted" || status === "streaming"}
						onSend={(text) => void sendMessage({ text })}
					/>
				</section>
				<DomainsPanel domains={domains} call={call} disabled={!open} />
			</div>
		</>
	);
}

function ConnectionBanner({ connection }: { connection: Connection }) {
	switch (connection.phase) {
		case "open":
			return null;
		case "connecting":
			return <Notice tone="info">Connecting…</Notice>;
		case "reconnecting":
			return <Notice tone="info">Reconnecting…</Notice>;
		case "lost":
			return (
				<div className="notice notice-error" role="alert">
					{connection.message}{" "}
					<button type="button" onClick={() => window.location.reload()}>
						Reload
					</button>
				</div>
			);
	}
}

function ChatInput({ disabled, onSend }: { disabled: boolean; onSend: (text: string) => void }) {
	const [text, setText] = useState("");
	const submit = (e?: FormEvent) => {
		e?.preventDefault();
		const trimmed = text.trim();
		if (disabled || trimmed === "") return;
		onSend(trimmed);
		setText("");
	};
	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === "Enter" && !e.shiftKey) submit(e);
	};
	return (
		<form className="chat-input" onSubmit={submit}>
			<textarea
				value={text}
				maxLength={MAX_MESSAGE_CHARS}
				rows={3}
				placeholder="Type a message (Enter to send, Shift+Enter for a new line)"
				onChange={(e) => setText(e.currentTarget.value)}
				onKeyDown={onKeyDown}
				aria-label="Message"
			/>
			<div className="actions">
				<span className="muted">
					{text.length}/{MAX_MESSAGE_CHARS}
				</span>
				<button type="submit" disabled={disabled || text.trim() === ""}>
					Send
				</button>
			</div>
		</form>
	);
}

function DomainsPanel({ domains, call, disabled }: { domains: DomainView[] | null; call: Call; disabled: boolean }) {
	const [hostname, setHostname] = useState("");
	const [formNote, setFormNote] = useState<string | null>(null);
	const [notes, setNotes] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState<Record<string, boolean>>({});

	const setNote = (host: string, note: string | null) =>
		setNotes(({ [host]: _old, ...rest }) => (note === null ? rest : { ...rest, [host]: note }));
	const setBusyFor = (host: string, value: boolean) => setBusy((b) => ({ ...b, [host]: value }));

	const add = async (e: FormEvent) => {
		e.preventDefault();
		if (hostname.trim() === "") return;
		setBusyFor("", true);
		try {
			const r = parsePlanResult(await call("addDomain", [hostname.trim()]));
			if (!r) setFormNote(UNEXPECTED);
			else if (!r.ok) setFormNote(r.message);
			else {
				setHostname("");
				setFormNote(r.created ? null : `${r.hostname} is already planned.`);
			}
		} catch {
			setFormNote(UNREACHABLE);
		} finally {
			setBusyFor("", false);
		}
	};

	const checkNow = async (host: string) => {
		setBusyFor(host, true);
		try {
			const r = parseCheckResult(await call("checkNow", [host]));
			// Success needs no note: the broadcast updates the card's status and last check.
			// A refusal (including the per-session rate limit) shows the agent's message.
			setNote(host, !r ? UNEXPECTED : r.ok ? null : r.message);
		} catch {
			setNote(host, UNREACHABLE);
		} finally {
			setBusyFor(host, false);
		}
	};

	const remove = async (host: string) => {
		setBusyFor(host, true);
		try {
			const r = parseRemoveResult(await call("removeDomain", [host]));
			setNote(host, !r ? UNEXPECTED : r.ok ? null : r.message);
		} catch {
			setNote(host, UNREACHABLE);
		} finally {
			setBusyFor(host, false);
		}
	};

	return (
		<section className="domains" aria-label="Domains">
			<h2>Domains</h2>
			<form className="add" onSubmit={add}>
				<input
					value={hostname}
					onChange={(e) => setHostname(e.currentTarget.value)}
					placeholder="shop.example.com"
					aria-label="Hostname"
					maxLength={300}
				/>
				<button type="submit" disabled={disabled || busy[""] === true || hostname.trim() === ""}>
					Add
				</button>
			</form>
			{formNote ? <Notice tone="info">{formNote}</Notice> : null}
			{domains === null ? (
				<p className="muted">Loading…</p>
			) : domains.length === 0 ? (
				<p className="muted">No domains yet.</p>
			) : (
				<ul className="domain-list">
					{domains.map((d) => (
						<DomainCard
							key={d.hostname}
							domain={d}
							note={notes[d.hostname] ?? null}
							disabled={disabled || busy[d.hostname] === true}
							onCheck={() => void checkNow(d.hostname)}
							onRemove={() => void remove(d.hostname)}
						/>
					))}
				</ul>
			)}
		</section>
	);
}
