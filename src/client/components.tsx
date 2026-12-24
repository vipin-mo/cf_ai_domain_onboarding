// Presentational pieces: props in, markup out, no hooks except local UI state.
// Every value is rendered as a React text child or attribute, which React escapes.
// Nothing here uses raw HTML (a test scans src/client for the ways to inject it).
import { useState, type ReactNode } from "react";
import { LIMIT_MESSAGE, MODEL_ERROR_MESSAGE } from "../shared";
import {
	CHECK_OUTCOME_LABELS,
	NOTES,
	RECORD_OUTCOME_LABELS,
	STATUS_LABELS,
	type Block,
} from "./view";
import type { CheckSummary, DnsRecord, DomainStatus, DomainView } from "./wire";

export function MessageBlocks({ blocks }: { blocks: Block[] }) {
	return (
		<>
			{blocks.map((block, i) => (
				<BlockView key={i} block={block} />
			))}
		</>
	);
}

function BlockView({ block }: { block: Block }) {
	switch (block.kind) {
		case "text":
			return <p className="text">{block.text}</p>;
		case "limit":
			return <Notice tone="warning">{LIMIT_MESSAGE}</Notice>;
		case "model_error":
			return <Notice tone="error">{MODEL_ERROR_MESSAGE}</Notice>;
		case "records":
			return <RecordsCard hostname={block.hostname} status={block.status} records={block.records} />;
		case "check":
			return (
				<div className="card">
					<p>
						DNS check for <strong>{block.hostname}</strong>: <StatusBadge status={block.status} />
					</p>
					<CheckDetails check={block} />
				</div>
			);
		case "status":
			return (
				<div className="card">
					<p>
						<strong>{block.hostname}</strong>: <StatusBadge status={block.status} />
					</p>
					{block.lastCheck ? <CheckDetails check={block.lastCheck} at={block.lastCheck.at} /> : <p>Not checked yet.</p>}
				</div>
			);
		case "tool_failure":
			return <Notice tone="info">{block.message}</Notice>;
		case "working":
			return <p className="muted">{block.label}</p>;
		case "tool_error":
			return <Notice tone="info">{NOTES.tool_error}</Notice>;
		case "unknown_tool":
			return <Notice tone="info">{NOTES.unknown_tool}</Notice>;
	}
}

export function Notice({ tone, children }: { tone: "info" | "warning" | "error"; children: ReactNode }) {
	return (
		<p className={`notice notice-${tone}`} role={tone === "info" ? "status" : "alert"}>
			{children}
		</p>
	);
}

export function StatusBadge({ status }: { status: DomainStatus }) {
	return <span className={`badge badge-${status}`}>{STATUS_LABELS[status]}</span>;
}

export function RecordsCard({ hostname, status, records }: { hostname: string; status: DomainStatus; records: DnsRecord[] }) {
	return (
		<div className="card">
			<p>
				DNS records for <strong>{hostname}</strong> <StatusBadge status={status} />
			</p>
			<RecordsTable records={records} />
			<p className="muted">Create both records at your DNS provider, then use Check now.</p>
		</div>
	);
}

function RecordsTable({ records }: { records: DnsRecord[] }) {
	return (
		<table className="records">
			<thead>
				<tr>
					<th>Type</th>
					<th>Name</th>
					<th>Value</th>
				</tr>
			</thead>
			<tbody>
				{records.map((r) => (
					<tr key={`${r.type} ${r.name}`}>
						<td>{r.type}</td>
						<td>
							<code>{r.name}</code> <CopyButton value={r.name} />
						</td>
						<td>
							<code>{r.value}</code> <CopyButton value={r.value} />
						</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

function CopyButton({ value }: { value: string }) {
	const [copied, setCopied] = useState(false);
	const copy = () => {
		navigator.clipboard.writeText(value).then(
			() => {
				setCopied(true);
				setTimeout(() => setCopied(false), 1500);
			},
			() => {}, // copying is a convenience; the value is on screen to select by hand
		);
	};
	return (
		<button type="button" className="small" onClick={copy}>
			{copied ? "Copied" : "Copy"}
		</button>
	);
}

function CheckDetails({ check, at }: { check: CheckSummary; at?: number }) {
	return (
		<>
			<p>
				{CHECK_OUTCOME_LABELS[check.outcome]}
				{at !== undefined ? <span className="muted"> (checked {formatTime(at)})</span> : null}
			</p>
			<ul className="outcomes">
				<li>CNAME: {RECORD_OUTCOME_LABELS[check.cname]}</li>
				<li>TXT: {RECORD_OUTCOME_LABELS[check.txt]}</li>
			</ul>
		</>
	);
}

export function DomainCard({
	domain,
	note,
	disabled,
	onCheck,
	onRemove,
}: {
	domain: DomainView;
	note: string | null;
	disabled: boolean;
	onCheck: () => void;
	onRemove: () => void;
}) {
	return (
		<li className="card">
			<p>
				<strong>{domain.hostname}</strong> <StatusBadge status={domain.status} />
			</p>
			{domain.status === "pending" ? <RecordsTable records={domain.records} /> : null}
			{domain.lastCheck ? (
				<CheckDetails check={domain.lastCheck} at={domain.lastCheck.at} />
			) : (
				<p className="muted">Not checked yet.</p>
			)}
			{domain.autoRecheck ? (
				<p className="muted">Next automatic check: {formatTime(domain.autoRecheck.nextAt)}</p>
			) : null}
			{note ? <Notice tone="info">{note}</Notice> : null}
			<div className="actions">
				<button type="button" onClick={onCheck} disabled={disabled}>
					Check now
				</button>
				<button type="button" onClick={onRemove} disabled={disabled}>
					Remove
				</button>
			</div>
		</li>
	);
}

export function formatTime(ms: number): string {
	return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
