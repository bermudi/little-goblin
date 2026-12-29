import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { ArrowLeft, Trash2 } from "lucide-react";
import type { AppShapeResponse } from "../../src/http/app-wire.ts";
import { ApiError, deleteShape, getShape, saveToShape } from "./api.ts";
import type { ConfirmRequest } from "./confirm.tsx";
import { GoblinAvatar } from "./GoblinAvatar.tsx";
import { describe } from "./opsShared.tsx";
import { shapeDocument, shapeMessage, webLink, withPatch } from "./shapeFrame.ts";
import type { ShapeMessage, ShapeState, ShapeValues } from "./shapeFrame.ts";
import { useLive } from "./useLive.tsx";

const OPENING_KEY = "goblin-shape-opening";
const SAVE_PAUSE_MS = 250;

function openingMark(): string | null {
	try {
		return window.localStorage.getItem(OPENING_KEY);
	} catch {
		return null;
	}
}

function markOpening(id: string | null): void {
	try {
		if (id === null) window.localStorage.removeItem(OPENING_KEY);
		else window.localStorage.setItem(OPENING_KEY, id);
	} catch (err) {
		console.warn("shape opening mark not kept", err);
	}
}

interface ShapeViewProps {
	token: string | null;
	id: string;
	onBack: () => void;
	onSay: (text: string) => void;
	ask: (request: ConfirmRequest) => Promise<boolean>;
}

export function ShapeView(props: ShapeViewProps) {
	const { token, id, onBack, onSay, ask } = props;
	const live = useLive("shapes");
	const listed = live.data?.shapes.find((shape) => shape.id === id);
	const [shape, setShape] = useState<AppShapeResponse | null>(null);
	const [failure, setFailure] = useState<{ message: string; gone: boolean } | null>(null);
	const [held, setHeld] = useState(() => openingMark() === id);
	const [broke, setBroke] = useState<string | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [removing, setRemoving] = useState(false);
	const back = useRef<HTMLButtonElement>(null);
	const pending = useRef<ShapeValues | null>(null);
	const sending = useRef<ShapeValues | null>(null);
	const seen = useRef({ version: -1, savedVersion: -1 });
	const reads = useRef(0);

	const read = async () => {
		const turn = ++reads.current;
		try {
			const next = await getShape(token, id);
			if (turn !== reads.current) return;
			seen.current = { version: next.version, savedVersion: next.savedVersion };
			setFailure(null);
			setShape({
				...next,
				saved: withPatch(withPatch(next.saved, sending.current ?? {}), waiting()),
			});
		} catch (err) {
			if (turn !== reads.current) return;
			console.error("shape read failed", err);
			setFailure({ message: describe(err), gone: err instanceof ApiError && err.status === 404 });
		}
	};
	const readLatest = useEffectEvent(() => void read());
	useEffect(() => {
		readLatest();
		return () => {
			reads.current += 1;
		};
	}, [id, token]);
	useEffect(() => {
		if (listed === undefined || seen.current.version === -1) return;
		if (listed.version > seen.current.version || listed.savedVersion > seen.current.savedVersion) readLatest();
	}, [listed]);

	const queue = (patch: ShapeValues) => {
		pending.current = patch;
	};
	const waiting = (): ShapeValues => pending.current ?? {};
	const flush = async () => {
		if (sending.current !== null || pending.current === null) return;
		const patch = pending.current;
		pending.current = null;
		sending.current = patch;
		try {
			const { savedVersion } = await saveToShape(token, id, patch);
			sending.current = null;
			setSaveError(null);
			const expected = seen.current.savedVersion + 1;
			seen.current.savedVersion = Math.max(seen.current.savedVersion, savedVersion);
			if (savedVersion > expected) void read();
		} catch (err) {
			console.error("shape save failed", err);
			sending.current = null;
			queue({ ...patch, ...waiting() });
			setSaveError(describe(err));
			return;
		}
		if (pending.current !== null) void flush();
	};
	const flushLatest = useEffectEvent(() => void flush());
	const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => {
		const leave = () => {
			if (saveTimer.current === undefined) return;
			clearTimeout(saveTimer.current);
			saveTimer.current = undefined;
			flushLatest();
		};
		window.addEventListener("pagehide", leave);
		return () => {
			window.removeEventListener("pagehide", leave);
			leave();
		};
	}, []);

	useEffect(() => {
		if (held) return;
		markOpening(id);
		const clear = () => markOpening(null);
		window.addEventListener("pagehide", clear);
		return () => {
			window.removeEventListener("pagehide", clear);
			clear();
		};
	}, [held, id]);
	useEffect(() => back.current?.focus({ preventScroll: true }), []);

	const name = shape?.name ?? listed?.name ?? "";
	const receive = (message: ShapeMessage) => {
		if (message.type === "settled") {
			markOpening(null);
			return;
		}
		if (message.type === "broke") {
			console.error("shape page error", { shape: id, message: message.message });
			setBroke((before) => before ?? message.message);
			return;
		}
		if (message.type === "save") {
			queue({ ...waiting(), ...message.patch });
			saveTimer.current ??= setTimeout(() => {
				saveTimer.current = undefined;
				void flush();
			}, SAVE_PAUSE_MS);
			return;
		}
		if (navigator.userActivation?.isActive !== true) {
			console.warn("shape asked to act without a tap", { shape: id, type: message.type });
			return;
		}
		if (message.type === "say") {
			onSay(message.text);
			return;
		}
		const link = webLink(message.url);
		if (link === null) return;
		void ask({ message: `Open ${link.href.slice(0, 300)}?`, confirmLabel: "Open" }).then((ok) => {
			if (ok) window.open(link.href, "_blank", "noopener,noreferrer");
		});
	};

	const remove = async () => {
		const ok = await ask({
			message: `Delete "${name}"? What you did on this screen is deleted too.`,
			confirmLabel: "Delete",
			danger: true,
		});
		if (!ok) return;
		setRemoving(true);
		try {
			await deleteShape(token, id);
			pending.current = null;
			await live.refresh();
			onBack();
		} catch (err) {
			console.error("shape delete failed", err);
			setSaveError(describe(err));
			setRemoving(false);
		}
	};

	return (
		<section className="shape-view" aria-label={name === "" ? "Shape" : name}>
			<header className="shape-bar">
				<button ref={back} type="button" className="shape-back" onClick={onBack}>
					<ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
					<GoblinAvatar size="sm" working={false} />
					<span>Back to chat</span>
				</button>
				<h1 className="shape-name">{name}</h1>
				{shape !== null && (
					<button
						type="button"
						className="header-action"
						aria-label={`Delete ${name}`}
						title="Delete this shape"
						disabled={removing}
						onClick={() => void remove()}
					>
						<Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
					</button>
				)}
			</header>
			{saveError !== null && (
				<p className="shape-note error" role="alert">
					Couldn't save: {saveError}{" "}
					<button type="button" onClick={() => void flush()}>Try again</button>
				</p>
			)}
			{broke !== null && (
				<p className="shape-note" role="status">
					Something on this screen isn't working.{" "}
					<button
						type="button"
						onClick={() => onSay(`The "${name}" shape (${id}) has an error: ${broke}. Please fix it.`)}
					>
						Ask Goblin to fix it
					</button>
				</p>
			)}
			{failure !== null && shape === null ? (
				<div className="shape-blank" role="alert">
					<p>{failure.message}</p>
					{!failure.gone && <button type="button" className="addbtn" onClick={() => void read()}>Try again</button>}
				</div>
			) : held ? (
				<div className="shape-blank">
					<p>This screen didn't finish opening last time.</p>
					<button type="button" className="addbtn" onClick={() => setHeld(false)}>Open it anyway</button>
				</div>
			) : shape === null ? (
				<div className="shape-blank" role="status">Opening…</div>
			) : (
				<ShapeFrame key={shape.pageVersion} shape={shape} onMessage={receive} />
			)}
		</section>
	);
}

function ShapeFrame({ shape, onMessage }: { shape: AppShapeResponse; onMessage: (message: ShapeMessage) => void }) {
	const frame = useRef<HTMLIFrameElement>(null);
	const { data, saved, images } = shape;
	const [first] = useState<{ page: string; state: ShapeState }>(() => ({ page: shape.page, state: { data, saved, images } }));
	const doc = useMemo(() => shapeDocument(first.page, first.state), [first]);
	const told = useRef<ShapeState>(first.state);
	const [loads, setLoads] = useState(0);
	const tell = useEffectEvent(() => {
		if (loads === 0) return;
		if (told.current.data === data && told.current.saved === saved && told.current.images === images) return;
		told.current = { data, saved, images };
		frame.current?.contentWindow?.postMessage({ goblinShapeState: told.current }, "*");
	});
	useEffect(() => tell(), [data, saved, images, loads]);
	const receive = useEffectEvent((event: MessageEvent) => {
		if (frame.current === null || event.source !== frame.current.contentWindow) return;
		const message = shapeMessage(event.data);
		if (message !== null) onMessage(message);
	});
	useEffect(() => {
		const listen = (event: MessageEvent) => receive(event);
		window.addEventListener("message", listen);
		return () => window.removeEventListener("message", listen);
	}, []);
	return (
		<iframe
			ref={frame}
			className="shape-frame"
			sandbox="allow-scripts"
			srcDoc={doc}
			title={shape.name}
			onLoad={() => {
				if (loads > 0) onMessage({ type: "broke", message: "it tried to open another page" });
				setLoads(loads + 1);
			}}
		/>
	);
}
