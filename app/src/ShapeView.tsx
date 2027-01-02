import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { ArrowLeft, Trash2 } from "lucide-react";
import type { AppShapeResponse } from "../../src/http/app-wire.ts";
import { ApiError, deleteShape, getShape, saveToShape } from "./api.ts";
import type { ConfirmRequest } from "./confirm.tsx";
import { GoblinAvatar } from "./GoblinAvatar.tsx";
import { describe } from "./opsShared.tsx";
import { shapeDocument, shapeMessage, webLink, withPatch } from "./shapeFrame.ts";
import type { ShapeMessage, ShapeState, ShapeValues } from "./shapeFrame.ts";
import { ShapeSaves } from "./shapeSaves.ts";
import type { ShapeSaveNotes } from "./shapeSaves.ts";
import { HOLD_SLACK_MS, ShapeTap } from "./shapeTap.ts";
import { useLive } from "./useLive.tsx";

const OPENING_PREFIX = "goblin-shape-opening:";

function openingMark(id: string): boolean {
	try {
		return window.localStorage.getItem(OPENING_PREFIX + id) !== null;
	} catch {
		return false;
	}
}

function markOpening(id: string): void {
	try {
		window.localStorage.setItem(OPENING_PREFIX + id, id);
	} catch (err) {
		console.warn("shape opening mark not kept", err);
	}
}

function clearOpening(id: string): void {
	try {
		window.localStorage.removeItem(OPENING_PREFIX + id);
	} catch (err) {
		console.warn("shape opening mark not cleared", err);
	}
}

function userActivationOf(event: MessageEvent): boolean | null {
	const raw: unknown = Reflect.get(event, "userActivation");
	if (typeof raw !== "object" || raw === null) return null;
	const active: unknown = Reflect.get(raw, "isActive");
	return typeof active === "boolean" ? active : null;
}

function parentActive(): boolean {
	return navigator.userActivation?.isActive === true;
}

type PageAction = Extract<ShapeMessage, { type: "say" | "open" }>;

interface ShapeViewProps {
	token: string | null;
	id: string;
	onBack: () => void;
	onSay: (text: string) => void;
	ask: (request: ConfirmRequest) => Promise<boolean>;
	asking: () => boolean;
	clock?: (() => number) | undefined;
}

export function ShapeView(props: ShapeViewProps) {
	const { token, id, onBack, onSay, ask, asking, clock } = props;
	const live = useLive("shapes");
	const listed = live.data?.shapes.find((shape) => shape.id === id);
	const [shape, setShape] = useState<AppShapeResponse | null>(null);
	const shapeRef = useRef<AppShapeResponse | null>(null);
	const [failure, setFailure] = useState<{ message: string; gone: boolean } | null>(null);
	const [held, setHeld] = useState(() => openingMark(id));
	const [broke, setBroke] = useState<string | null>(null);
	const [notes, setNotes] = useState<ShapeSaveNotes>({ saveError: null, tooBig: null });
	const [deleteError, setDeleteError] = useState<string | null>(null);
	const [removing, setRemoving] = useState(false);
	const back = useRef<HTMLButtonElement>(null);
	const seen = useRef({ version: -1, savedVersion: -1 });
	const reads = useRef(0);
	const savesRef = useRef<ShapeSaves | null>(null);
	const tokenRef = useRef(token);
	tokenRef.current = token;
	const goneRef = useRef(false);
	const removingRef = useRef(false);
	const tapRef = useRef<ShapeTap | null>(null);
	if (tapRef.current === null) tapRef.current = new ShapeTap(clock);
	const tap = tapRef.current;
	const heldRequest = useRef<PageAction | null>(null);
	const heldTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const refusalLogged = useRef(false);

	const applyShape = (next: AppShapeResponse | null) => {
		shapeRef.current = next;
		setShape(next);
	};
	const clearHeldRequest = () => {
		heldRequest.current = null;
		if (heldTimer.current !== undefined) {
			clearTimeout(heldTimer.current);
			heldTimer.current = undefined;
		}
	};
	const dropUnsaved = () => {
		clearHeldRequest();
		savesRef.current?.drop();
		savesRef.current = null;
		setNotes({ saveError: null, tooBig: null });
	};

	async function read(): Promise<void> {
		const turn = ++reads.current;
		try {
			const next = await getShape(tokenRef.current, id);
			if (turn !== reads.current) return;
			const previous = shapeRef.current;
			if (previous !== null && previous.createdAt !== next.createdAt) {
				dropUnsaved();
				setBroke(null);
			}
			const saves = makeSaves(next.createdAt);
			seen.current = { version: next.version, savedVersion: next.savedVersion };
			setFailure(null);
			goneRef.current = false;
			applyShape({ ...next, saved: withPatch(next.saved, saves.overlay()) });
		} catch (err) {
			if (turn !== reads.current) return;
			console.error("shape read failed", err);
			if (err instanceof ApiError && err.status === 404) {
				dropUnsaved();
				clearOpening(id);
				setBroke(null);
				setFailure({ message: describe(err), gone: true });
				goneRef.current = true;
				seen.current = { version: -1, savedVersion: -1 };
				applyShape(null);
			} else {
				setFailure({ message: describe(err), gone: false });
			}
		}
	}

	function makeSaves(createdAt: string): ShapeSaves {
		const current = savesRef.current;
		if (current !== null && current.createdAt === createdAt) return current;
		current?.drop();
		const instance = new ShapeSaves({
			shapeId: id,
			createdAt,
			send: (body, options) => saveToShape(tokenRef.current, id, body, options),
			onNotes: (next) => setNotes(next),
			onRead: () => void read(),
			onMissing: () => void read(),
			onSaved: (savedVersion) => {
				const expected = seen.current.savedVersion + 1;
				seen.current.savedVersion = Math.max(seen.current.savedVersion, savedVersion);
				if (savedVersion > expected) void read();
			},
		});
		savesRef.current = instance;
		setNotes({ saveError: instance.saveError(), tooBig: instance.tooBig() });
		return instance;
	}

	const readLatest = useEffectEvent(() => void read());
	useEffect(() => {
		readLatest();
		return () => {
			reads.current += 1;
		};
	}, [id, token]);
	useEffect(() => {
		if (live.data === null) return;
		const current = shapeRef.current;
		if (current === null) {
			if (goneRef.current && listed !== undefined) readLatest();
			return;
		}
		if (listed === undefined || listed.createdAt !== current.createdAt) {
			readLatest();
			return;
		}
		if (listed.version > seen.current.version || listed.savedVersion > seen.current.savedVersion) {
			readLatest();
		}
	}, [live.data, listed]);
	useEffect(() => {
		const input = () => {
			tap.appInput();
			refusalLogged.current = false;
		};
		const events = ["pointerdown", "mousedown", "pointerup", "touchend", "keydown"] as const;
		for (const name of events) window.addEventListener(name, input, true);
		return () => {
			for (const name of events) window.removeEventListener(name, input, true);
		};
	}, [tap]);
	useEffect(() => () => clearHeldRequest(), []);
	useEffect(() => {
		const leave = () => savesRef.current?.leave();
		window.addEventListener("pagehide", leave);
		return () => {
			window.removeEventListener("pagehide", leave);
			savesRef.current?.dispose();
		};
	}, []);

	useEffect(() => {
		if (held) return;
		markOpening(id);
		const clear = () => clearOpening(id);
		window.addEventListener("pagehide", clear);
		return () => {
			window.removeEventListener("pagehide", clear);
			clear();
		};
	}, [held, id]);
	useEffect(() => back.current?.focus({ preventScroll: true }), []);

	const name = shape?.name ?? listed?.name ?? "";

	const logRefusal = (message: PageAction) => {
		if (refusalLogged.current) return;
		refusalLogged.current = true;
		console.warn("shape asked to act without a tap", { shape: id, type: message.type });
	};

	const perform = (message: PageAction) => {
		if (message.type === "say") {
			onSay(message.text);
			return;
		}
		const link = webLink(message.url);
		if (link === null) return;
		const messageText =
			link.href.length > 300
				? `Open this page on ${link.host}? The link is long (${link.href.length} characters). Scroll to read all of it.`
				: `Open this page on ${link.host}?`;
		void ask({ message: messageText, detail: link.href, confirmLabel: "Open" }).then((ok) => {
			if (!ok) {
				tap.dismissed();
				return;
			}
			window.open(link.href, "_blank", "noopener,noreferrer");
		});
	};

	const receive = (message: ShapeMessage, frameActive: boolean | null) => {
		if (message.type === "settled") {
			clearOpening(id);
			return;
		}
		if (message.type === "broke") {
			console.error("shape page error", { shape: id, message: message.message });
			setBroke((before) => before ?? message.message);
			return;
		}
		if (message.type === "save") {
			savesRef.current?.tap(message.patch);
			return;
		}
		clearHeldRequest();
		if (asking() || removingRef.current) return;
		const decision = tap.decide({ parentActive: parentActive(), frameActive });
		if (decision === "refuse") {
			logRefusal(message);
			return;
		}
		if (decision !== "act") {
			heldRequest.current = message;
			heldTimer.current = setTimeout(() => {
				heldTimer.current = undefined;
				const pendingAction = heldRequest.current;
				heldRequest.current = null;
				if (pendingAction === null || asking() || removingRef.current) return;
				const again = tap.decide({ parentActive: parentActive(), frameActive: null });
				if (again !== "act") {
					logRefusal(pendingAction);
					return;
				}
				refusalLogged.current = false;
				perform(pendingAction);
			}, Math.ceil(decision.holdMs) + HOLD_SLACK_MS);
			return;
		}
		refusalLogged.current = false;
		perform(message);
	};

	const remove = async () => {
		const current = shapeRef.current;
		if (current === null) return;
		const ok = await ask({
			message: `Delete "${name}"? What you did on this screen is deleted too.`,
			confirmLabel: "Delete",
			danger: true,
		});
		if (!ok) {
			tap.dismissed();
			return;
		}
		setRemoving(true);
		removingRef.current = true;
		setDeleteError(null);
		try {
			await deleteShape(tokenRef.current, id, current.createdAt);
			savesRef.current?.drop();
			savesRef.current = null;
			clearOpening(id);
			await live.refresh();
			onBack();
		} catch (err) {
			console.error("shape delete failed", err);
			if (err instanceof ApiError && err.status === 404) {
				setRemoving(false);
				removingRef.current = false;
				void read();
				return;
			}
			setDeleteError(describe(err));
			setRemoving(false);
			removingRef.current = false;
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
			{notes.saveError !== null && (
				<p className="shape-note error" role="alert">
					Couldn't save: {notes.saveError}{" "}
					<button type="button" onClick={() => savesRef.current?.retry()}>Try again</button>
				</p>
			)}
			{notes.tooBig !== null && (
				<p className="shape-note" role="status">
					One change was too big to keep: {notes.tooBig}{" "}
					<button type="button" onClick={() => savesRef.current?.dismissTooBig()}>Dismiss</button>
				</p>
			)}
			{deleteError !== null && (
				<p className="shape-note error" role="alert">
					Couldn't delete: {deleteError}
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
				<ShapeFrame key={`${shape.createdAt}:${shape.pageVersion}`} shape={shape} onMessage={receive} />
			)}
		</section>
	);
}

function ShapeFrame({
	shape,
	onMessage,
}: {
	shape: AppShapeResponse;
	onMessage: (message: ShapeMessage, frameActive: boolean | null) => void;
}) {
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
		if (message !== null) onMessage(message, userActivationOf(event));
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
				if (loads > 0) onMessage({ type: "broke", message: "it tried to open another page" }, null);
				setLoads(loads + 1);
			}}
		/>
	);
}
