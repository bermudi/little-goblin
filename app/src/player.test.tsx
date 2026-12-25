import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import type { UIMessage } from "ai";
import {
	PlayerBar,
	SPEECH_RATES,
	playTrack,
	stopPlayer,
	tfmt,
	trackTitle,
	usePlayerStatus,
} from "./player.tsx";
import { AudioCard } from "./AudioCard.tsx";
import { ActionBar } from "./chat/MetaLine.tsx";

const flush = () => new Promise((r) => setTimeout(r, 0));

class FakeAudio {
	static made: FakeAudio[] = [];
	url: string;
	preload = "";
	duration = 0;
	currentTime = 0;
	playbackRate = 1;
	preservesPitch = false;
	paused = true;
	error: { code: number } | null = null;
	onended: (() => void) | null = null;
	onerror: (() => void) | null = null;
	ontimeupdate: (() => void) | null = null;
	onloadedmetadata: (() => void) | null = null;
	plays = 0;
	playRejected: Error | null = null;
	constructor(url: string) {
		this.url = url;
		FakeAudio.made.push(this);
	}
	play(): Promise<void> {
		this.plays++;
		if (this.playRejected !== null) {
			this.paused = true;
			return Promise.reject(this.playRejected);
		}
		this.paused = false;
		return Promise.resolve();
	}
	pause() {
		this.paused = true;
	}
	metadata(seconds: number) {
		this.duration = seconds;
		this.onloadedmetadata?.();
	}
	end() {
		this.onended?.();
	}
	tailError() {
		this.currentTime = 1.5;
		this.error = { code: 3 };
		this.onerror?.();
	}
	headError(code = 4) {
		this.error = { code };
		this.onerror?.();
	}
}

const parts = (count: number) => Array.from({ length: count }, () => new Blob(["ogg-bytes"], { type: "audio/ogg" }));

const start = async (key: string, title: string, count = 2) => {
	await act(async () => {
		void playTrack({ key, title, load: async () => parts(count) });
		await flush();
	});
};

const loadMetadata = async (durations: number[], from = 0) => {
	await act(async () => {
		FakeAudio.made.slice(from).forEach((a, i) => a.metadata(durations[i] ?? 1));
		await flush();
	});
};

const openPlayer = async (key = "read:a", title = "Reply read aloud", durations = [3, 4]) => {
	await start(key, title, durations.length);
	await loadMetadata(durations);
};

describe("player", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	const saved = new Map<string, unknown>();
	const realCreate = URL.createObjectURL;
	const realRevoke = URL.revokeObjectURL;
	let created: string[] = [];
	let revoked: string[] = [];

	const installGlobal = (name: string, value: unknown) => {
		if (!saved.has(name)) saved.set(name, Reflect.get(globalThis, name));
		Reflect.set(globalThis, name, value);
	};

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		saved.clear();
		created = [];
		revoked = [];
		URL.createObjectURL = (blob: Blob) => {
			const url = realCreate(blob);
			created.push(url);
			return url;
		};
		URL.revokeObjectURL = (url: string) => {
			revoked.push(url);
			realRevoke(url);
		};
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		installGlobal("localStorage", win.localStorage);
		installGlobal("Event", win.Event);
		installGlobal("Audio", FakeAudio as unknown as typeof Audio);
		win.localStorage.removeItem("goblin.speech.rate");
		FakeAudio.made = [];
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		stopPlayer();
	});

	afterEach(async () => {
		if (root !== null) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		stopPlayer();
		URL.createObjectURL = realCreate;
		URL.revokeObjectURL = realRevoke;
		await win.happyDOM.close();
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		for (const [name, value] of saved) {
			if (value === undefined) Reflect.deleteProperty(globalThis, name);
			else Reflect.set(globalThis, name, value);
		}
		saved.clear();
	});

	const mount = async (jsx: ReactElement) => {
		root = createRoot(container);
		await act(async () => {
			root?.render(jsx);
		});
	};

	const clickAria = async (label: string) => {
		const btn = container.querySelector(`button[aria-label="${label}"]`);
		expect(btn).not.toBeNull();
		await act(async () => {
			btn?.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
			await flush();
		});
	};

	const bar = () => container.querySelector(".player-bar");

	test("tfmt renders clock time, clamping nonsense to zero", () => {
		expect(tfmt(0)).toBe("0:00");
		expect(tfmt(42)).toBe("0:42");
		expect(tfmt(187)).toBe("3:07");
		expect(tfmt(61)).toBe("1:01");
		expect(tfmt(3723)).toBe("1:02:03");
		expect(tfmt(-4)).toBe("0:00");
	});

	test("trackTitle strips audio extensions, stored prefixes and underscores", () => {
		expect(trackTitle("voice-note.ogg")).toBe("voice-note");
		expect(trackTitle("my_long_recording.webm")).toBe("my long recording");
		expect(trackTitle("sound.mp3")).toBe("sound");
		expect(trackTitle("clip.m4a")).toBe("clip");
		expect(trackTitle("voice-11111111-2222-4333-8444-555555555555-voice-note.ogg")).toBe("voice-note");
		expect(trackTitle("app-6f5347e8-bd44-4ca4-9f22-2221f2773b60-holiday_plan.pdf")).toBe("holiday plan.pdf");
		expect(trackTitle("app-6f5347e8-bd44-4ca4-9f22-2221f2773b60-audio_clip.m4a")).toBe("audio clip");
		expect(trackTitle("report.md")).toBe("report.md");
	});

	test("loading shows the title, Loading… and close", async () => {
		const gate = Promise.withResolvers<Blob[]>();
		await mount(<PlayerBar />);
		await act(async () => {
			void playTrack({ key: "read:a", title: "Reply read aloud", load: () => gate.promise });
			await flush();
		});
		expect(bar()?.getAttribute("role")).toBe("region");
		expect(bar()?.getAttribute("aria-label")).toBe("Player");
		expect(bar()?.textContent).toContain("Reply read aloud");
		expect(bar()?.textContent).toContain("Loading…");
		expect(container.querySelector('button[aria-label="Close player"]')).not.toBeNull();
		await clickAria("Close player");
		expect(bar()).toBeNull();
		await act(async () => {
			gate.resolve(parts(1));
			await flush();
		});
		expect(FakeAudio.made).toHaveLength(0);
		expect(bar()).toBeNull();
	});

	test("read opens the player on part one with the whole timeline", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		expect(bar()).not.toBeNull();
		expect(container.textContent).toContain("0:00 / 0:07");
		expect(container.textContent).toContain("1×");
		const first = FakeAudio.made[0]!;
		expect(first.paused).toBe(false);
		expect(first.plays).toBe(1);
		expect(first.playbackRate).toBe(1);
		expect(first.preservesPitch).toBe(true);
	});

	test("part end advances to the next part; the last end closes the player", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		await act(async () => {
			FakeAudio.made[0]?.end();
			await flush();
		});
		expect(container.textContent).toContain("0:03 / 0:07");
		expect(FakeAudio.made[1]?.plays).toBe(1);
		expect(FakeAudio.made[0]?.paused).toBe(true);
		await act(async () => {
			FakeAudio.made[1]?.end();
			await flush();
		});
		expect(bar()).toBeNull();
	});

	test("an error after audible playback advances — heard audio is not a failure", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		await act(async () => {
			FakeAudio.made[0]?.tailError();
			await flush();
		});
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(FakeAudio.made[1]?.plays).toBe(1);
	});

	test("an error with no sound behind it shows the failed bar with title and message", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		await act(async () => {
			FakeAudio.made[0]?.headError(4);
			await flush();
		});
		expect(container.querySelector('[role="alert"]')?.textContent).toBe(
			"Couldn't play this at part 1/2. The file is damaged, or this browser can't play its format.",
		);
		expect(bar()?.textContent).toContain("Reply read aloud");
		expect(container.querySelector(".player-inner")?.classList.contains("player-simple")).toBe(true);
		await clickAria("Close player");
		expect(bar()).toBeNull();
	});

	test("a single-part error reads without part numbering", async () => {
		await mount(<PlayerBar />);
		await openPlayer("read:a", "Reply read aloud", [3]);
		await act(async () => {
			FakeAudio.made[0]?.headError(3);
			await flush();
		});
		expect(container.querySelector('[role="alert"]')?.textContent).toBe(
			"Couldn't play this (media error 3).",
		);
	});

	test("a multi-part track with a part that never reports a duration fails loud", async () => {
		await mount(<PlayerBar />);
		await start("read:a", "Reply read aloud", 2);
		await act(async () => {
			FakeAudio.made[0]?.headError(4);
			await flush();
		});
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Couldn't play this",
		);
		expect(bar()).not.toBeNull();
		expect(revoked.sort()).toEqual(created.sort());
	});

	test("a single part with an infinite duration plays with the slider disabled", async () => {
		await mount(<PlayerBar />);
		await openPlayer("file:sound", "sound", [Infinity]);
		const slider = container.querySelector<HTMLInputElement>('input[aria-label="Position"]');
		expect(slider?.disabled).toBe(true);
		expect(container.querySelector(".player-time")?.textContent).toBe("0:00");
		expect(FakeAudio.made[0]?.paused).toBe(false);
		await act(async () => {
			FakeAudio.made[0]!.currentTime = 5;
			FakeAudio.made[0]!.ontimeupdate?.();
			await flush();
		});
		expect(container.querySelector(".player-time")?.textContent).toBe("0:05");
		expect(container.textContent).not.toContain("/");
	});

	test("seek steps cross part boundaries by global position", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		await clickAria("Forward 10 seconds");
		expect(FakeAudio.made[0]?.paused).toBe(true);
		expect(FakeAudio.made[1]?.plays).toBe(1);
		expect(Math.abs((FakeAudio.made[1]?.currentTime ?? 0) - 3.99)).toBeLessThan(0.01);
		await clickAria("Back 10 seconds");
		expect(FakeAudio.made[0]?.plays).toBe(2);
		expect(FakeAudio.made[0]?.currentTime).toBe(0);
		expect(FakeAudio.made[1]?.paused).toBe(true);
	});

	test("speed cycles the rate list onto the live element and persists", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		await clickAria("Playback speed");
		expect(container.textContent).toContain("1.25×");
		expect(FakeAudio.made[0]?.playbackRate).toBe(1.25);
		expect(win.localStorage.getItem("goblin.speech.rate")).toBe("1.25");
		for (let i = 0; i < SPEECH_RATES.length - 1; i++) await clickAria("Playback speed");
		expect(container.textContent).toContain("1×");
		expect(FakeAudio.made[0]?.playbackRate).toBe(1);
	});

	test("a stored rate loads on the next start", async () => {
		win.localStorage.setItem("goblin.speech.rate", "1.5");
		await mount(<PlayerBar />);
		await openPlayer();
		expect(container.textContent).toContain("1.5×");
		expect(FakeAudio.made[0]?.playbackRate).toBe(1.5);
	});

	test("a blocked resume keeps the player open at the same spot", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		FakeAudio.made[0]!.playRejected = new DOMException("blocked", "NotAllowedError");
		await clickAria("Back 10 seconds");
		expect(bar()).not.toBeNull();
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Couldn't play this: blocked");
		expect(FakeAudio.made[0]?.paused).toBe(true);
		FakeAudio.made[0]!.playRejected = null;
		await clickAria("Play");
		expect(FakeAudio.made[0]?.paused).toBe(false);
		expect(container.querySelector('[role="alert"]')).toBeNull();
	});

	test("pausing pauses the live element; play resumes it", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		await clickAria("Pause");
		expect(FakeAudio.made[0]?.paused).toBe(true);
		expect(container.textContent).toContain("0:00 / 0:07");
		await clickAria("Play");
		expect(FakeAudio.made[0]?.paused).toBe(false);
	});

	test("starting a second read stops the first at once", async () => {
		await mount(<PlayerBar />);
		await openPlayer("read:first", "first", [3, 4]);
		const gate = Promise.withResolvers<Blob[]>();
		await act(async () => {
			void playTrack({ key: "read:second", title: "second", load: () => gate.promise });
			await flush();
		});
		expect(FakeAudio.made[0]?.paused).toBe(true);
		expect(revoked.sort()).toEqual(created.sort());
		expect(container.querySelectorAll(".player-bar")).toHaveLength(1);
		await act(async () => {
			gate.resolve(parts(1));
			await flush();
		});
		await loadMetadata([4], 2);
		expect(FakeAudio.made[2]?.paused).toBe(false);
		expect(container.textContent).toContain("second");
		expect(container.querySelectorAll(".player-bar")).toHaveLength(1);
	});

	test("a slow earlier load never replaces or cuts off a newer request", async () => {
		await mount(<PlayerBar />);
		const gates: PromiseWithResolvers<Blob[]>[] = [];
		const startDeferred = async (key: string, title: string) => {
			const gate = Promise.withResolvers<Blob[]>();
			gates.push(gate);
			await act(async () => {
				void playTrack({ key, title, load: () => gate.promise });
				await flush();
			});
		};
		await startDeferred("read:a", "a long message");
		await startDeferred("read:b", "a short one");
		const serve = async (index: number, seconds: number) => {
			const before = FakeAudio.made.length;
			await act(async () => {
				gates[index]?.resolve(parts(1));
				await flush();
			});
			const made = FakeAudio.made.slice(before);
			await act(async () => {
				for (const audio of made) audio.metadata(seconds);
				await flush();
			});
			return made[0];
		};
		const short = await serve(1, 3);
		const long = await serve(0, 3);
		expect(short?.paused).toBe(false);
		expect(long).toBeUndefined();
		expect(container.textContent).toContain("a short one");
		expect(container.textContent).not.toContain("a long message");
	});

	test("stop during a load cancels it and revokes nothing", async () => {
		await mount(<PlayerBar />);
		const gate = Promise.withResolvers<Blob[]>();
		await act(async () => {
			void playTrack({ key: "read:a", title: "slow", load: () => gate.promise });
			await flush();
		});
		await clickAria("Close player");
		await act(async () => {
			gate.resolve(parts(2));
			await flush();
		});
		expect(FakeAudio.made).toHaveLength(0);
		expect(created).toEqual([]);
		expect(bar()).toBeNull();
	});

	test("a failed load shows the title and message in the bar; close clears it", async () => {
		await mount(<PlayerBar />);
		await act(async () => {
			void playTrack({
				key: "read:a",
				title: "Broken read",
				load: async () => {
					throw new Error("tts down");
				},
			});
			await flush();
		});
		expect(bar()?.textContent).toContain("Broken read");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("tts down");
		await clickAria("Close player");
		expect(bar()).toBeNull();
	});

	test("playback survives unmount of the component that started it", async () => {
		function Starter() {
			useEffect(() => {
				void playTrack({ key: "read:a", title: "Reply read aloud", load: async () => parts(1) });
			}, []);
			return null;
		}
		await mount(<Starter />);
		await act(async () => {
			await flush();
		});
		await loadMetadata([3]);
		await act(async () => {
			root?.unmount();
			root = null;
		});
		expect(FakeAudio.made[0]?.paused).toBe(false);
		await mount(<PlayerBar />);
		expect(bar()?.textContent).toContain("Reply read aloud");
		expect(FakeAudio.made[0]?.paused).toBe(false);
	});

	test("close closes the player and quiets every element", async () => {
		await mount(<PlayerBar />);
		await openPlayer();
		await clickAria("Close player");
		expect(bar()).toBeNull();
		expect(FakeAudio.made[0]?.paused).toBe(true);
		expect(revoked.sort()).toEqual(created.sort());
	});

	test("object urls are revoked on stop, replace and failed load", async () => {
		await mount(<PlayerBar />);
		await openPlayer("read:a", "a", [3, 4]);
		const firstUrls = [...created];
		await start("read:b", "b", 1);
		await loadMetadata([2], 2);
		expect(revoked.sort()).toEqual(firstUrls.sort());
		const secondUrl = created[2]!;
		await act(async () => {
			FakeAudio.made[2]?.headError(4);
			await flush();
		});
		expect(revoked).toContain(secondUrl);
	});

	test("replacing a track while its metadata loads revokes its urls at once", async () => {
		await mount(<PlayerBar />);
		await start("read:a", "a", 1);
		expect(created).toHaveLength(1);
		const gate = Promise.withResolvers<Blob[]>();
		await act(async () => {
			void playTrack({ key: "read:b", title: "b", load: () => gate.promise });
			await flush();
		});
		expect(revoked).toContain(created[0]!);
		expect(FakeAudio.made[0]?.paused).toBe(true);
		await act(async () => {
			gate.resolve(parts(1));
			await flush();
		});
		await loadMetadata([2], 1);
		expect(container.textContent).toContain("b");
		expect(FakeAudio.made[1]?.paused).toBe(false);
	});

	test("position ticks do not re-render a usePlayerStatus consumer", async () => {
		let renders = 0;
		function StatusProbe() {
			const status = usePlayerStatus("file:x");
			renders++;
			return <span className="status-probe">{status}</span>;
		}
		await mount(
			<>
				<StatusProbe />
				<PlayerBar />
			</>,
		);
		expect(container.querySelector(".status-probe")?.textContent).toBe("idle");
		await start("file:x", "sound", 1);
		expect(container.querySelector(".status-probe")?.textContent).toBe("loading");
		await loadMetadata([10]);
		expect(container.querySelector(".status-probe")?.textContent).toBe("playing");
		const before = renders;
		await act(async () => {
			for (let i = 1; i <= 5; i++) {
				FakeAudio.made[0]!.currentTime = i;
				FakeAudio.made[0]!.ontimeupdate?.();
				await flush();
			}
		});
		expect(renders).toBe(before);
		expect(container.querySelector(".player-time")?.textContent).toBe("0:05 / 0:10");
		expect(container.querySelector(".status-probe")?.textContent).toBe("playing");
		await clickAria("Pause");
		expect(container.querySelector(".status-probe")?.textContent).toBe("paused");
		await clickAria("Close player");
		expect(container.querySelector(".status-probe")?.textContent).toBe("idle");
	});

	test("AudioCard shows the length, plays its track and toggles it", async () => {
		const downloads: number[] = [];
		await mount(
			<AudioCard
				trackKey="file:sound"
				title="sound"
				blob={new Blob(["ogg"], { type: "audio/ogg" })}
				onDownload={() => downloads.push(1)}
			/>,
		);
		expect(FakeAudio.made).toHaveLength(1);
		await act(async () => {
			FakeAudio.made[0]!.metadata(42);
			await flush();
		});
		expect(container.querySelector(".audio-card-length")?.textContent).toBe("0:42");
		const play = () =>
			container.querySelector('button[aria-label="Play sound"], button[aria-label="Pause sound"]') as HTMLButtonElement;
		expect(play().getAttribute("aria-label")).toBe("Play sound");
		await act(async () => {
			play().dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
			await flush();
		});
		expect(FakeAudio.made).toHaveLength(2);
		await act(async () => {
			FakeAudio.made[1]!.metadata(42);
			await flush();
		});
		expect(play().getAttribute("aria-label")).toBe("Pause sound");
		expect(FakeAudio.made[1]!.paused).toBe(false);
		await act(async () => {
			play().dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
			await flush();
		});
		expect(play().getAttribute("aria-label")).toBe("Play sound");
		expect(FakeAudio.made[1]!.paused).toBe(true);
		const download = [...container.querySelectorAll("button")].find((b) => b.textContent === "Download");
		await act(async () => {
			download?.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
		});
		expect(downloads).toEqual([1]);
	});

	test("the message action bar's read button names the action it performs", async () => {
		const msg = {
			id: "a1",
			role: "assistant",
			parts: [{ type: "text", text: "hello" }],
		} as UIMessage;
		const fetchCalls: string[] = [];
		installGlobal("fetch", (input: RequestInfo | URL) => {
			fetchCalls.push(String(input));
			return Promise.resolve(
				new Response(JSON.stringify({ chunks: [btoa("ogg")], mediaType: "audio/ogg" }), {
					status: 200,
				}),
			);
		});
		await mount(
			<>
				<ActionBar
					message={msg}
					busy={false}
					onRetry={null}
					token="tok"
					rateable={false}
					rating={null}
					ratingPending={false}
					ratingError={null}
					onRate={() => {}}
				/>
				<PlayerBar />
			</>,
		);
		const readBtn = () =>
			container.querySelector('button[aria-label$="aloud"]') as HTMLButtonElement;
		expect(readBtn().getAttribute("aria-label")).toBe("Read aloud");
		expect(readBtn().textContent).toBe("▶ Read");
		await act(async () => {
			readBtn().dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
			await flush();
		});
		expect(fetchCalls).toEqual(["/api/app/tts"]);
		expect(readBtn().textContent).toBe("Loading…");
		expect(readBtn().disabled).toBe(true);
		expect(bar()?.textContent).toContain("Reply read aloud");
		await loadMetadata([3]);
		expect(readBtn().getAttribute("aria-label")).toBe("Stop reading aloud");
		expect(readBtn().textContent).toBe("■ Stop");
		await act(async () => {
			root?.render(<PlayerBar />);
		});
		expect(FakeAudio.made[0]?.paused).toBe(false);
		expect(bar()?.textContent).toContain("Reply read aloud");
		await clickAria("Close player");
		expect(bar()).toBeNull();
	});
});
