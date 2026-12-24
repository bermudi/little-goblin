// Shared memory-browser pieces: the Memories tab and the chat header's
// thread-sources sheet render the same rows, the same detail sheet,
// and the same forget affordance — one implementation, two surfaces.
// The forget protocol itself is server-owned; both surfaces only ask.
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import type { MemoryDocDetailResponse, MemoryDocListItem } from "../../src/http/operator-wire.ts";
import { forgetMemoryDocument, getMemoryDocument } from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { describe, relTime, relTimeAgo } from "./opsShared.tsx";

// exchange/<conversation>/<n>/<uuid> → a human row label. The raw id is
// server plumbing: in a thread sheet every row shares one conversation,
// and the trailing uuid is a message id the operator never uses — the
// list reads as "Exchange 30" plus a sub line, not an id dump. Anything
// else falls back to the raw id.
export function memoryDocLabel(id: string): string | null {
	const match = /^exchange\/.+\/(\d+)\/[0-9a-f-]{36}$/.exec(id);
	return match === null ? null : `Exchange ${match[1]}`;
}

export function MemoryDocRow({
	doc,
	onOpen,
}: {
	doc: MemoryDocListItem;
	onOpen: (id: string) => void;
}) {
	const label = memoryDocLabel(doc.id);
	return (
		<button type="button" className="doc-row" onClick={() => onOpen(doc.id)}>
			<span className={`doc-id${label === null ? " mono" : ""}`}>{label ?? doc.id}</span>
			<span className="doc-sub">
				{relTime(doc.createdAt)} · {doc.textLength.toLocaleString()} chars · {doc.factCount}{" "}
				{doc.factCount === 1 ? "fact" : "facts"}
			</span>
			<span className="chev">›</span>
		</button>
	);
}

// The detail sheet's state machine: open/close/forget with the
// supersede discipline the Memories tab established — a slow detail
// fetch must not reopen a sheet the operator left, and a forget landing
// in the gap between open and fetch still closes the pending sheet.
export function useMemoryDocSheet(
	token: string | null,
	onForgotten: (id: string) => void,
): {
	detail: MemoryDocDetailResponse | null;
	detailErr: string | null;
	forgetting: boolean;
	open: (id: string) => void;
	close: () => void;
	forget: (id: string) => void;
	// The forget ask's sheet — the caller mounts it inside its own root.
	view: ReactNode;
} {
	const [detail, setDetail] = useState<MemoryDocDetailResponse | null>(null);
	const [loadErr, setLoadErr] = useState<string | null>(null);
	const [forgetFailed, setForgetFailed] = useState<{ id: string; message: string } | null>(null);
	const [forgetting, setForgetting] = useState<ReadonlySet<string>>(new Set<string>());
	const markForgetting = (id: string, busy: boolean) =>
		setForgetting((prev) => {
			const next = new Set(prev);
			if (busy) next.add(id);
			else next.delete(id);
			return next;
		});
	const detailSeq = useRef(0);
	// The open sheet's document id, separate from `detail`: while the
	// sheet's GET is still in flight detail is null, and a forget that
	// lands in that gap must still fence the pending fetch.
	const openDocId = useRef<string | null>(null);
	const confirm = useConfirm();

	const open = (id: string) => {
		const seq = ++detailSeq.current;
		openDocId.current = id;
		setDetail(null);
		setLoadErr(null);
		setForgetFailed((prev) => (prev?.id === id ? null : prev));
		void getMemoryDocument(token, id).then(
			(d) => {
				if (seq !== detailSeq.current) return;
				setDetail(d);
			},
			(err: unknown) => {
				if (seq !== detailSeq.current) return;
				setLoadErr(describe(err));
			},
		);
	};

	const close = () => {
		++detailSeq.current;
		openDocId.current = null;
		setDetail(null);
	};

	const forget = async (id: string) => {
		if (
			!(await confirm.ask({
				message:
					"Forget this exchange? It will be deleted from memory and redacted locally.",
				confirmLabel: "Forget",
				danger: true,
			}))
		)
			return;
		markForgetting(id, true);
		setLoadErr(null);
		setForgetFailed(null);
		void forgetMemoryDocument(token, id).then(
			() => {
				markForgetting(id, false);
				// A forget that resolves late must not dump a document the
				// operator opened in the meantime — and must not skip
				// invalidation just because the forgotten doc's own sheet is
				// mid-fetch (detail reads null then). The open id is the live
				// identity either way.
				if (openDocId.current === id) {
					++detailSeq.current;
					openDocId.current = null;
					setDetail(null);
				}
				onForgotten(id);
			},
			(err: unknown) => {
				markForgetting(id, false);
				setForgetFailed({ id, message: describe(err) });
			},
		);
	};

	const shownId = detail?.document.id ?? null;
	const forgetErr =
		forgetFailed !== null && (shownId === null || shownId === forgetFailed.id) ? forgetFailed.message : null;

	return {
		detail,
		detailErr: loadErr ?? forgetErr,
		forgetting: shownId !== null && forgetting.has(shownId),
		open,
		close,
		forget: (id: string) => {
			void forget(id).catch((err: unknown) => console.error("forget memory document failed", err));
		},
		view: confirm.view,
	};
}

// The detail view: exchange card + facts + forget. The parent owns the
// back row and the sheet's placement.
export function MemoryDocDetail({
	detail,
	forgetting,
	detailErr,
	onForget,
}: {
	detail: MemoryDocDetailResponse;
	forgetting: boolean;
	detailErr: string | null;
	onForget: (id: string) => void;
}) {
	return (
		<>
			<h2 className="ops-h2">
				Exchange <span className="mono">{detail.document.id}</span>
			</h2>
			<div className="card">
				<div className="doc-meta">
					<span>retained {relTimeAgo(detail.document.createdAt)}</span>
					<span>updated {relTimeAgo(detail.document.updatedAt)}</span>
					{detail.document.conversationId !== null && (
						<span className="mono">{detail.document.conversationId}</span>
					)}
				</div>
				{detail.originalText !== null && <pre className="doc-text">{detail.originalText}</pre>}
				<button
					type="button"
					className="danger"
					disabled={forgetting}
					onClick={() => onForget(detail.document.id)}
				>
					{forgetting ? "Forgetting…" : "Forget this exchange"}
				</button>
				{detailErr !== null && <p className="error" role="alert">{detailErr}</p>}
			</div>
			<h2 className="ops-h2">Facts ({detail.factsTotal})</h2>
			<div className="card">
				{detail.facts.length === 0 && <p className="empty">No facts extracted.</p>}
				{detail.facts.map((f) => (
					<div
						key={f.id}
						className={f.state === "valid" || f.state === null ? "fact" : "fact stale"}
					>
						<div className="fact-text">{f.text}</div>
						<div className="cap">
							{[f.factType, f.state, f.entities]
								.filter((x): x is string => x !== null && x !== "")
								.join(" · ")}
						</div>
					</div>
				))}
			</div>
		</>
	);
}
