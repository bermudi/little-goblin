import { useEffect, useState } from "react";
import { playTrack, tfmt, togglePlayer, usePlayerStatus } from "./player.tsx";

const METADATA_TIMEOUT_MS = 10_000;

export function AudioCard({
	trackKey,
	title,
	blob,
	onDownload,
}: {
	trackKey: string;
	title: string;
	blob: Blob;
	onDownload: () => void;
}) {
	const status = usePlayerStatus(trackKey);
	const [length, setLength] = useState<number | null>(null);
	useEffect(() => {
		let live = true;
		const url = URL.createObjectURL(blob);
		const AudioCtor = typeof Audio !== "undefined" ? Audio : window.Audio;
		const el = new AudioCtor(url);
		el.preload = "metadata";
		const clear = () => {
			el.onloadedmetadata = null;
			el.onerror = null;
		};
		const finish = (seconds: number | null) => {
			clearTimeout(timer);
			clear();
			URL.revokeObjectURL(url);
			if (live) setLength(seconds);
		};
		const timer = setTimeout(() => finish(null), METADATA_TIMEOUT_MS);
		el.onloadedmetadata = () => {
			finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
		};
		el.onerror = () => finish(null);
		return () => {
			live = false;
			clearTimeout(timer);
			clear();
			URL.revokeObjectURL(url);
		};
	}, [blob]);
	const current = status === "playing" || status === "paused";
	const toggle = () => {
		if (current) togglePlayer();
		else if (status === "idle") void playTrack({ key: trackKey, title, load: async () => [blob] });
	};
	return (
		<span className="audio-card">
			<button
				type="button"
				className="audio-card-play"
				aria-label={status === "playing" ? `Pause ${title}` : `Play ${title}`}
				disabled={status === "loading"}
				onClick={toggle}
			>
				{status === "playing" ? "⏸" : "▶"}
			</button>
			<span className="audio-card-title">{title}</span>
			{length !== null && <span className="audio-card-length">{tfmt(length)}</span>}
			<button
				type="button"
				className="audio-card-download"
				onClick={onDownload}
			>
				Download
			</button>
		</span>
	);
}
