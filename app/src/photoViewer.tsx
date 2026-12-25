import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { Dialog, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";
import { downloadInApp } from "./download.ts";

export type Photo = { name: string; src: string | (() => Promise<Blob>) };

type Shown = { photo: Photo; returnFocus: Element | null; id: number };

const TAP_ZOOM = 2.5;
const MAX_ZOOM = 6;
const TAP_SLOP = 8;

let shown: Shown | null = null;
let count = 0;
let entryPushed = false;
let ownBack = false;
let dismissed: (() => void) | null = null;
const listeners = new Set<() => void>();

function show(next: Shown | null): void {
	shown = next;
	for (const listener of listeners) listener();
}

function onOurEntry(): boolean {
	const state: unknown = window.history.state;
	return typeof state === "object" && state !== null && "goblinPhoto" in state;
}

export function openPhoto(photo: Photo, returnFocus: Element | null = document.activeElement): void {
	if (!entryPushed) {
		const state: unknown = window.history.state;
		window.history.pushState({ ...(typeof state === "object" && state !== null ? state : {}), goblinPhoto: true }, "");
		entryPushed = true;
	}
	count += 1;
	show({ photo, returnFocus, id: count });
}

function closePhoto(): void {
	show(null);
	if (!entryPushed) return;
	entryPushed = false;
	if (!onOurEntry()) return;
	ownBack = true;
	window.history.back();
}

export function dismissPhoto(): Promise<void> {
	if (shown === null) return Promise.resolve();
	return new Promise((resolve) => {
		closePhoto();
		if (ownBack) dismissed = resolve;
		else resolve();
	});
}

export function photoTookPop(): boolean {
	if (ownBack) {
		ownBack = false;
		dismissed?.();
		dismissed = null;
		return true;
	}
	if (!entryPushed) return false;
	entryPushed = false;
	show(null);
	return true;
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export function PhotoViewer() {
	const current = useSyncExternalStore(subscribe, () => shown);
	useEffect(
		() => () => {
			shown = null;
			entryPushed = false;
			ownBack = false;
		},
		[],
	);
	if (current === null) return null;
	const { photo, returnFocus, id } = current;
	return (
		<Dialog
			key={id}
			open
			onOpenChange={(open) => {
				if (!open) closePhoto();
			}}
		>
			<DialogContent
				className="photo-viewer"
				initialFocus=".photo-close"
				{...(returnFocus instanceof HTMLElement ? { finalFocus: returnFocus } : {})}
			>
				<PhotoPane photo={photo} />
			</DialogContent>
		</Dialog>
	);
}

type Loaded = { url: string } | { error: string } | null;

function PhotoPane({ photo }: { photo: Photo }) {
	const { name, src } = photo;
	const [loaded, setLoaded] = useState<Loaded>(typeof src === "string" ? { url: src } : null);
	const [attempt, setAttempt] = useState(0);
	const [kept, setKept] = useState<string | null>(null);
	useEffect(() => {
		if (typeof src !== "string") return;
		let live = true;
		let url: string | null = null;
		fetch(src)
			.then((res) => res.blob())
			.then(
				(blob) => {
					if (!live) return;
					url = URL.createObjectURL(blob);
					setKept(url);
				},
				(error: unknown) => console.warn("photo copy failed", error),
			);
		return () => {
			live = false;
			if (url !== null) URL.revokeObjectURL(url);
		};
	}, [src]);
	useEffect(() => {
		if (typeof src === "string") return;
		let live = true;
		let url: string | null = null;
		setLoaded(null);
		src().then(
			(blob) => {
				if (!live) return;
				url = URL.createObjectURL(blob);
				setLoaded({ url });
			},
			(error: unknown) => {
				if (live) setLoaded({ error: error instanceof Error ? error.message : String(error) });
			},
		);
		return () => {
			live = false;
			if (url !== null) URL.revokeObjectURL(url);
		};
	}, [src, attempt]);

	const download = (event: ReactMouseEvent, url: string) => {
		const inApp = downloadInApp(name, async () => (await fetch(url)).blob());
		if (inApp) event.preventDefault();
	};

	return (
		<>
			<header className="photo-bar">
				<DialogTitle className="photo-name">{name}</DialogTitle>
				{loaded !== null && "url" in loaded && (
					<a
						className="photo-download"
						href={kept ?? loaded.url}
						download={name}
						onClick={(event) => download(event, kept ?? loaded.url)}
					>
						Download
					</a>
				)}
				<button type="button" className="photo-close" aria-label="Close" onClick={closePhoto}>
					×
				</button>
			</header>
			{loaded === null && <p className="photo-note">Loading…</p>}
			{loaded !== null && "error" in loaded && (
				<div className="photo-note">
					<p role="alert">
						Couldn't open {name}: {loaded.error}
					</p>
					<button type="button" className="photo-retry" onClick={() => setAttempt((n) => n + 1)}>
						Try again
					</button>
				</div>
			)}
			{loaded !== null && "url" in loaded && <ZoomStage url={loaded.url} name={name} />}
		</>
	);
}

type Point = { x: number; y: number };
type View = { scale: number; x: number; y: number };

const FIT: View = { scale: 1, x: 0, y: 0 };

function held(view: View, image: HTMLElement | null, stage: HTMLElement): View {
	const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale));
	if (scale === 1 || image === null) return { ...FIT, scale };
	const maxX = Math.max(0, (image.offsetWidth * scale - stage.clientWidth) / 2);
	const maxY = Math.max(0, (image.offsetHeight * scale - stage.clientHeight) / 2);
	return {
		scale,
		x: Math.min(maxX, Math.max(-maxX, view.x)),
		y: Math.min(maxY, Math.max(-maxY, view.y)),
	};
}

function fromCentre(stage: HTMLElement, point: Point): Point {
	const box = stage.getBoundingClientRect();
	return { x: point.x - box.left - box.width / 2, y: point.y - box.top - box.height / 2 };
}

function ZoomStage({ url, name }: { url: string; name: string }) {
	const [view, setView] = useState<View>(FIT);
	const image = useRef<HTMLImageElement>(null);
	const fingers = useRef(new Map<number, Point>());
	const start = useRef<Point>({ x: 0, y: 0 });
	const moved = useRef(false);

	const down = (event: ReactPointerEvent<HTMLButtonElement>) => {
		const point = { x: event.clientX, y: event.clientY };
		if (fingers.current.size === 0) {
			start.current = point;
			moved.current = false;
		} else moved.current = true;
		fingers.current.set(event.pointerId, point);
	};

	const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
		const before = fingers.current.get(event.pointerId);
		if (before === undefined) return;
		const stage = event.currentTarget;
		const now = { x: event.clientX, y: event.clientY };
		const other = [...fingers.current].find(([id]) => id !== event.pointerId)?.[1];
		fingers.current.set(event.pointerId, now);
		if (Math.hypot(now.x - start.current.x, now.y - start.current.y) > TAP_SLOP) moved.current = true;
		if (other === undefined) {
			if (!moved.current) return;
			setView((v) => held({ ...v, x: v.x + now.x - before.x, y: v.y + now.y - before.y }, image.current, stage));
			return;
		}
		const was = Math.hypot(before.x - other.x, before.y - other.y);
		const is = Math.hypot(now.x - other.x, now.y - other.y);
		if (was === 0) return;
		const oldMid = fromCentre(stage, { x: (before.x + other.x) / 2, y: (before.y + other.y) / 2 });
		const newMid = fromCentre(stage, { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 });
		setView((v) => {
			const scale = Math.min(MAX_ZOOM, Math.max(1, (v.scale * is) / was));
			const by = scale / v.scale;
			return held(
				{ scale, x: newMid.x - (oldMid.x - v.x) * by, y: newMid.y - (oldMid.y - v.y) * by },
				image.current,
				stage,
			);
		});
	};

	const up = (event: ReactPointerEvent<HTMLButtonElement>) => {
		fingers.current.delete(event.pointerId);
	};

	const tap = (event: ReactMouseEvent<HTMLButtonElement>) => {
		const dragged = moved.current;
		moved.current = false;
		if (dragged && event.detail !== 0) return;
		const stage = event.currentTarget;
		const at = event.detail === 0 ? { x: 0, y: 0 } : fromCentre(stage, { x: event.clientX, y: event.clientY });
		setView((v) =>
			v.scale > 1
				? FIT
				: held({ scale: TAP_ZOOM, x: at.x * (1 - TAP_ZOOM), y: at.y * (1 - TAP_ZOOM) }, image.current, stage),
		);
	};

	return (
		<button
			type="button"
			className="photo-zoom"
			aria-label={view.scale > 1 ? "Zoom out" : "Zoom in"}
			onPointerDown={(event) => {
				event.currentTarget.setPointerCapture(event.pointerId);
				down(event);
			}}
			onPointerMove={move}
			onPointerUp={up}
			onPointerCancel={up}
			onClick={tap}
		>
			<img
				ref={image}
				src={url}
				alt={name}
				draggable={false}
				style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
			/>
		</button>
	);
}
