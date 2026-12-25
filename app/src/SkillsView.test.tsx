import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { decideSkillProposal } from "../../src/skill-decisions.ts";
import { shownFingerprint } from "../../src/skill-fingerprint.ts";
import { FileTooLargeError, listSkills, readSkillFile, type SkillFileResponse } from "../../src/stateview.ts";
import { SkillsView } from "./SkillsView.tsx";
import { LiveStore } from "./live.ts";
import { withLive } from "./testkit.ts";

let home: string;
let win: Window;
let container: HTMLElement;
let root: Root | null = null;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "skills-view-"));
	win = new Window({ url: "http://localhost/app/skills" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
		["IS_REACT_ACT_ENVIRONMENT", true],
	] as const) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Reflect.set(globalThis, name, value);
	}
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	await win.happyDOM.close();
	globalThis.fetch = realFetch;
	for (const [name, descriptor] of globals) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	globals.clear();
	rmSync(home, { recursive: true, force: true });
});

const skillMd = (description: string, body: string) =>
	`---\nname: NAME\ndescription: ${description}\n---\n${body}\n`;

function writeSkill(
	base: string,
	name: string,
	description: string,
	body: string,
	extra?: [string, string],
) {
	mkdirSync(join(base, name), { recursive: true });
	writeFileSync(join(base, name, "SKILL.md"), skillMd(description, body).replace("NAME", name));
	if (extra !== undefined) writeFileSync(join(base, name, extra[0]), extra[1]);
}

// Only HTTP is replaced: the list, the file reads and the decision all run
// the real disk mechanics, so the lifecycle proven here is the real one.
function diskServer(
	skills: string,
	proposed: string,
	posts: { name: string; action: string; fingerprint?: string | null }[] = [],
	attentionReads: number[] = [],
) {
	const workspaceDir = join(home, "workspace");
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/skills") return Response.json(listSkills(skills, proposed));
			if (url.pathname === "/api/app/attention") {
				attentionReads.push(listSkills(skills, proposed).proposed.length);
				return Response.json({ items: [], unavailable: [] });
			}
			if (url.pathname === "/api/app/skills/file") {
				const origin = url.searchParams.get("origin");
				if (origin !== "skills" && origin !== "proposed")
					return Response.json({ error: "bad origin" }, { status: 400 });
				let file: SkillFileResponse | null;
				try {
					file = readSkillFile(
						skills,
						proposed,
						origin,
						url.searchParams.get("name") ?? "",
						url.searchParams.get("path") ?? "",
					);
				} catch (err) {
					if (err instanceof FileTooLargeError)
						return Response.json(
							{ error: `${err.rel} is too large to show (${(err.size / 1048576).toFixed(1)} MB)` },
							{ status: 413 },
						);
					throw err;
				}
				return file === null
					? Response.json({ error: "not found" }, { status: 404 })
					: Response.json(file);
			}
			if (url.pathname === "/api/app/skills/decide" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as {
					name: string;
					action: "install" | "discard";
					fingerprint?: string | null;
				};
				posts.push(body);
				if ((body.fingerprint ?? null) !== shownFingerprint(proposed, body.name))
					return Response.json({ error: "This draft changed after you opened it." }, { status: 409 });
				const outcome = decideSkillProposal(
					{ workspaceDir, skillsDir: skills, proposedDir: proposed },
					body.name,
					body.action,
				);
				if (!outcome.ok) return Response.json({ error: outcome.reason }, { status: 409 });
				return Response.json({
					ok: true,
					skill: body.name,
					action: outcome.action,
					replaced: outcome.action === "install" ? outcome.replaced : false,
					state: outcome.action === "install" ? "installed" : "gone",
				});
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
}

const button = (scope: Element, label: string) =>
	[...scope.querySelectorAll("button")].find((el) => el.textContent === label);

test("proposals come first with their diff open; installed skills say what they do", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Look up the forecast for a city.", "live body");
	writeSkill(skills, "notes", "Keep short notes.", "n");
	writeSkill(proposed, "weather", "Look up the forecast for a city.", "updated body");
	writeSkill(proposed, "tide", "Read tide tables.", "tide body");
	diskServer(skills, proposed);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));

	const headings = [...container.querySelectorAll(".ops-h2")].map((h) => h.textContent);
	expect(headings).toEqual(["Proposed (2)", "Installed (2)"]);
	const cards = [...container.querySelectorAll(".skill-proposal")];
	const update = cards.find((c) => c.querySelector(".op-item-title")?.textContent === "weather")!;
	expect(update.querySelector(".pill")?.textContent).toBe("update");
	expect(update.querySelector(".diff-line.del")?.textContent).toBe("-live body");
	expect(update.querySelector(".diff-line.add")?.textContent).toBe("+updated body");
	expect(button(update, "Install update")).toBeDefined();
	expect(button(update, "Discard update")).toBeDefined();
	// A new skill has no diff, so its SKILL.md is already open.
	const fresh = cards.find((c) => c.querySelector(".op-item-title")?.textContent === "tide")!;
	expect(fresh.querySelector(".pill")?.textContent).toBe("new");
	expect(fresh.querySelector("pre")?.textContent).toContain("tide body");
	// SKILL.md's frontmatter is metadata, not evidence — the source skips it.
	expect(fresh.querySelector("pre")?.textContent).not.toContain("name: tide");
	expect(button(fresh, "Install")).toBeDefined();
	// The table carries the description from SKILL.md.
	const rows = [...container.querySelectorAll(".dtable .dt-row")];
	expect(rows.map((r) => r.textContent)).toEqual([
		expect.stringContaining("Keep short notes."),
		expect.stringContaining("Look up the forecast for a city."),
	]);
});

test("opening a skill replaces the list with its detail; back returns", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Look up the forecast.", "live body", ["refs.md", "more"]);
	diskServer(skills, proposed);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	await act(async () => (container.querySelector(".dt-row") as HTMLElement).click());
	expect(container.querySelector(".dtable")).toBeNull();
	expect(document.activeElement?.textContent).toBe("‹ Skills");
	expect(container.querySelector(".prose")?.textContent).toBe("Look up the forecast.");
	// SKILL.md reads without a click; another file is one click away.
	expect(container.querySelector("pre")?.textContent).toContain("live body");
	await act(async () => button(container, "refs.md")?.click());
	expect(container.querySelector("pre")?.textContent).toBe("more");
	await act(async () => button(container, "‹ Skills")?.click());
	expect(container.querySelector(".dtable")).not.toBeNull();
	expect(document.activeElement?.querySelector(".dt-main")?.textContent).toBe("weather");
});

test("a draft that changed since it was shown is refused, then shown again", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	mkdirSync(skills, { recursive: true });
	writeSkill(proposed, "tide", "Read tide tables.", "shown body");
	diskServer(skills, proposed);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	writeSkill(proposed, "tide", "Read tide tables.", "swapped body");
	await act(async () => button(container, "Install")?.click());

	expect(existsSync(join(skills, "tide"))).toBe(false);
	const card = container.querySelector(".skill-proposal")!;
	expect(card.textContent).toContain("This draft changed after you opened it.");
	expect(card.querySelector("pre")?.textContent).toContain("swapped body");

	await act(async () => button(container, "Install")?.click());
	expect(readFileSync(join(skills, "tide/SKILL.md"), "utf8")).toContain("swapped body");
});

test("Install update puts the proposed files on disk and the proposal leaves the list", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Old.", "live body");
	writeSkill(proposed, "weather", "New.", "updated body", ["extra.md", "added"]);
	const posts: { name: string; action: string; fingerprint?: string | null }[] = [];
	const attentionReads: number[] = [];
	diskServer(skills, proposed, posts, attentionReads);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	await act(async () => button(container, "Install update")?.click());
	expect(posts).toEqual([{ name: "weather", action: "install", fingerprint: expect.any(String) }]);
	expect(attentionReads).toEqual([0]);
	expect(readFileSync(join(skills, "weather/SKILL.md"), "utf8")).toContain("updated body");
	expect(readFileSync(join(skills, "weather/extra.md"), "utf8")).toBe("added");
	expect(container.querySelector(".skill-proposal")).toBeNull();
	expect(container.querySelector(".dt-row")?.textContent).toContain("New.");
});

test("discarding an update deletes the staged copy, never the installed one", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Old.", "live body");
	writeSkill(proposed, "weather", "New.", "updated body");
	const posts: { name: string; action: string; fingerprint?: string | null }[] = [];
	diskServer(skills, proposed, posts);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	await act(async () => button(container, "Discard update")?.click());
	expect(posts).toEqual([{ name: "weather", action: "discard", fingerprint: expect.any(String) }]);
	expect(existsSync(join(proposed, "weather"))).toBe(false);
	expect(readFileSync(join(skills, "weather/SKILL.md"), "utf8")).toContain("live body");
	expect(container.querySelector(".skill-proposal")).toBeNull();
	expect(container.querySelector(".dt-row")).not.toBeNull();
});

test("a skill without frontmatter still lists, saying it has no description", async () => {
	const skills = join(home, "skills");
	mkdirSync(join(skills, "bare"), { recursive: true });
	writeFileSync(join(skills, "bare/SKILL.md"), "just text");
	diskServer(skills, join(home, "proposed"));
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	expect(container.querySelector(".dt-row")?.textContent).toContain("No description");
});

test("an oversized file in an update says so and the proposal can still be discarded", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Old.", "live body", ["refs.md", "small"]);
	writeSkill(proposed, "weather", "New.", "live body", ["refs.md", "small"]);
	writeFileSync(join(proposed, "weather", "blob.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
	const posts: { name: string; action: string; fingerprint?: string | null }[] = [];
	diskServer(skills, proposed, posts);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	const card = container.querySelector(".skill-proposal")!;
	expect(card.querySelector(".op-item-title")?.textContent).toBe("weather");
	const entry = [...card.querySelectorAll(".skill-diff-file")].find((d) =>
		d.querySelector("summary")?.textContent?.startsWith("blob.txt"),
	)!;
	expect(entry.querySelector("summary")?.textContent).toBe("blob.txt — added");
	expect(entry.textContent).toContain("too large to show (2.0 MB) — no line diff");
	expect(entry.querySelector(".diff-line")).toBeNull();
	const discard = button(card, "Discard update")!;
	expect(discard.disabled).toBe(false);
	await act(async () => discard.click());
	expect(posts).toEqual([{ name: "weather", action: "discard", fingerprint: expect.any(String) }]);
	expect(existsSync(join(proposed, "weather"))).toBe(false);
});

test("an oversized file in a new proposal is named under the new-skill line", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(proposed, "tide", "Read tide tables.", "tide body", ["blob.txt", "x"]);
	writeFileSync(join(proposed, "tide", "blob.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
	diskServer(skills, proposed);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	const card = container.querySelector(".skill-proposal")!;
	expect(card.querySelector(".pill")?.textContent).toBe("new");
	expect(card.textContent).toContain("New skill — no installed copy to compare.");
	expect(card.textContent).toContain("blob.txt is too large to show (2.0 MB).");
	expect(button(card, "Discard")).toBeDefined();
});

test("an unreadable proposal says why, offers only Discard, and the discard works", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Old.", "live body");
	writeSkill(proposed, "weather", "New.", "updated body");
	const notes = join(proposed, "weather", "notes.md");
	writeFileSync(notes, "secret");
	chmodSync(notes, 0o000);
	const posts: { name: string; action: string; fingerprint?: string | null }[] = [];
	diskServer(skills, proposed, posts);
	root = createRoot(container);
	try {
		await act(async () => root?.render(withLive(<SkillsView token={null} />)));
		const card = container.querySelector(".skill-proposal")!;
		expect(card.querySelector(".op-item-title")?.textContent).toBe("weather");
		expect(card.querySelector(".error")?.textContent).toBe(
			"This proposal can't be read (permission denied on weather/notes.md).",
		);
		expect(card.querySelector(".skill-diff")).toBeNull();
		expect(card.querySelector(".skill-files")).toBeNull();
		expect(card.querySelector(".pill")?.textContent ?? "").not.toContain("update");
		expect(button(card, "Install update")).toBeUndefined();
		expect(button(card, "Install")).toBeUndefined();
		const discard = button(card, "Discard");
		expect(discard).toBeDefined();
		await act(async () => discard?.click());
		expect(posts).toEqual([{ name: "weather", action: "discard", fingerprint: null }]);
		expect(existsSync(join(proposed, "weather"))).toBe(false);
	} finally {
		if (existsSync(notes)) chmodSync(notes, 0o644);
	}
});

test("Discard on a proposal folder Goblin may not move says why, in plain words", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(proposed, "weather", "New.", "updated body");
	const folder = join(proposed, "weather");
	const posts: { name: string; action: string; fingerprint?: string | null }[] = [];
	diskServer(skills, proposed, posts);
	root = createRoot(container);
	try {
		chmodSync(folder, 0o000);
		await act(async () => root?.render(withLive(<SkillsView token={null} />)));
		const card = container.querySelector(".skill-proposal")!;
		await act(async () => button(card, "Discard")?.click());
		expect(posts).toEqual([{ name: "weather", action: "discard", fingerprint: null }]);
		expect([...card.querySelectorAll(".error")].map((e) => e.textContent)).toEqual([
			"This proposal can't be read (permission denied on weather).",
			"Can't discard weather: permission denied on weather. Fix its permissions, then try again.",
		]);
		expect(card.textContent).not.toContain("internal");
		expect(existsSync(folder)).toBe(true);
	} finally {
		chmodSync(folder, 0o755);
	}
});

test("an oversized SKILL.md in a new proposal shows the reason instead of internal", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(proposed, "tide", "Read tide tables.", "tide body");
	writeFileSync(join(proposed, "tide", "SKILL.md"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
	diskServer(skills, proposed);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	const card = container.querySelector(".skill-proposal")!;
	expect(card.querySelector(".op-item-title")?.textContent).toBe("tide");
	expect(card.querySelector(".error")?.textContent).toBe("SKILL.md is too large to show (2.0 MB)");
	expect(card.querySelector("pre")).toBeNull();
	expect(button(card, "Discard")).toBeDefined();
});

test("a slow file response never overwrites a newer selection", async () => {
	const skills = join(home, "skills");
	writeSkill(skills, "weather", "d", "a body", ["b.md", "b body"]);
	const pending = new Map<string, (r: Response) => void>();
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/skills")
				return Response.json(listSkills(skills, join(home, "p")));
			if (url.pathname === "/api/app/skills/file")
				return new Promise<Response>((resolve) =>
					pending.set(url.searchParams.get("path") ?? "", resolve),
				);
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	await act(async () => (container.querySelector(".dt-row") as HTMLElement).click());
	// SKILL.md was requested on open; the operator then picks b.md.
	await act(async () => button(container, "b.md")?.click());
	await act(async () => pending.get("b.md")!(Response.json({ content: "bee" })));
	await act(async () => pending.get("SKILL.md")!(Response.json({ content: "aye" })));
	expect(container.querySelector("pre")?.textContent).toBe("bee");
	expect(container.querySelector(".error")).toBeNull();
});

function installScrollSpy() {
	const calls: Element[] = [];
	const proto = win.HTMLElement.prototype as unknown as {
		scrollIntoView?: (options?: unknown) => void;
	};
	const original = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
	proto.scrollIntoView = function (this: Element) {
		calls.push(this);
	};
	return {
		calls,
		restore() {
			if (original === undefined) Reflect.deleteProperty(proto, "scrollIntoView");
			else Object.defineProperty(proto, "scrollIntoView", original);
		},
	};
}

const cardFor = (name: string) =>
	[...container.querySelectorAll(".skill-proposal")].find(
		(c) => c.querySelector(".op-item-title")?.textContent === name,
	);

test("focus scrolls the named proposal once per focus object; an unknown name scrolls nothing", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Old.", "live body");
	writeSkill(proposed, "weather", "New.", "updated body");
	writeSkill(proposed, "tide", "Read tide tables.", "tide body");
	diskServer(skills, proposed);
	const spy = installScrollSpy();
	const store = new LiveStore(null);
	try {
		root = createRoot(container);
		await act(async () => root?.render(withLive(<SkillsView token={null} />, store)));
		const tideCard = cardFor("tide")!;
		expect(tideCard).toBeDefined();
		expect(spy.calls).toEqual([]);

		const focus = { name: "tide" };
		await act(async () => root?.render(withLive(<SkillsView token={null} focus={focus} />, store)));
		expect(spy.calls).toHaveLength(1);
		expect(spy.calls[0]).toBe(tideCard);
		expect(tideCard.getAttribute("tabindex")).toBe("-1");

		await act(async () => root?.render(withLive(<SkillsView token={null} focus={focus} />, store)));
		expect(spy.calls).toHaveLength(1);

		await act(async () =>
			root?.render(withLive(<SkillsView token={null} focus={{ name: "tide" }} />, store)),
		);
		expect(spy.calls).toHaveLength(2);
		expect(spy.calls[1]).toBe(tideCard);

		await act(async () =>
			root?.render(withLive(<SkillsView token={null} focus={{ name: "nope" }} />, store)),
		);
		expect(spy.calls).toHaveLength(2);
	} finally {
		spy.restore();
	}
});

test("focus while an installed skill's detail is open returns to the list and scrolls", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Old.", "live body");
	writeSkill(proposed, "weather", "New.", "updated body");
	diskServer(skills, proposed);
	const spy = installScrollSpy();
	const store = new LiveStore(null);
	try {
		root = createRoot(container);
		await act(async () => root?.render(withLive(<SkillsView token={null} />, store)));
		await act(async () => (container.querySelector(".dt-row") as HTMLElement).click());
		expect(container.querySelector(".skill-proposal")).toBeNull();
		await act(async () =>
			root?.render(withLive(<SkillsView token={null} focus={{ name: "weather" }} />, store)),
		);
		const card = cardFor("weather")!;
		expect(card).toBeDefined();
		expect(container.querySelector(".dtable")).not.toBeNull();
		expect(spy.calls).toHaveLength(1);
		expect(spy.calls[0]).toBe(card);
	} finally {
		spy.restore();
	}
});

test("a resize of the proposals list re-scrolls until the operator interacts", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(proposed, "alpha", "First.", "alpha body");
	writeSkill(proposed, "tide", "Read tide tables.", "tide body");
	diskServer(skills, proposed);
	const callbacks: Array<() => void> = [];
	const observed: Element[] = [];
	class RecordingObserver {
		constructor(callback: () => void) {
			callbacks.push(callback);
		}
		observe(target: Element) {
			observed.push(target);
		}
		unobserve() {}
		disconnect() {}
	}
	Reflect.set(win, "ResizeObserver", RecordingObserver);
	const spy = installScrollSpy();
	try {
		root = createRoot(container);
		await act(async () =>
			root?.render(withLive(<SkillsView token={null} focus={{ name: "tide" }} />, new LiveStore(null))),
		);
		const tideCard = cardFor("tide")!;
		expect(spy.calls).toHaveLength(1);
		expect(spy.calls[0]).toBe(tideCard);
		const list = container.querySelector(".skill-proposals")!;
		expect(observed.some((el) => el === list)).toBe(true);
		expect(list === container.querySelector(".skill-proposals")).toBe(true);

		const fireResize = callbacks.at(-1)!;
		await act(async () => fireResize());
		expect(spy.calls).toHaveLength(2);
		expect(spy.calls[1]).toBe(tideCard);

		await act(async () => {
			win.dispatchEvent(new win.Event("wheel"));
		});
		await act(async () => fireResize());
		expect(spy.calls).toHaveLength(2);
	} finally {
		spy.restore();
	}
});

test("a proposal missing from the cached list is scrolled to when it loads, unless the operator interacted", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(proposed, "alpha", "First.", "alpha body");
	diskServer(skills, proposed);
	const spy = installScrollSpy();
	const store = new LiveStore(null);
	try {
		root = createRoot(container);
		await act(async () =>
			root?.render(withLive(<SkillsView token={null} focus={{ name: "tide" }} />, store)),
		);
		expect(spy.calls).toHaveLength(0);
		writeSkill(proposed, "tide", "Read tide tables.", "tide body");
		await act(async () => store.refresh("skills"));
		expect(spy.calls).toHaveLength(1);
		expect(spy.calls[0] === cardFor("tide")).toBe(true);

		await act(async () =>
			root?.render(withLive(<SkillsView token={null} focus={{ name: "wave" }} />, store)),
		);
		await act(async () => {
			win.dispatchEvent(new win.Event("wheel"));
		});
		writeSkill(proposed, "wave", "Read waves.", "wave body");
		await act(async () => store.refresh("skills"));
		expect(cardFor("wave")).toBeDefined();
		expect(spy.calls).toHaveLength(1);
	} finally {
		spy.restore();
	}
});

test("an open installed skill shows the new text once the skill changes", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "Look up the forecast.", "first body");
	diskServer(skills, proposed);
	const live = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />, live)));
	await act(async () => (container.querySelector(".dt-row") as HTMLElement).click());
	expect(container.querySelector("pre")?.textContent).toContain("first body");
	writeSkill(skills, "weather", "Look up the forecast.", "second body, longer than the first");
	await act(async () => live.refresh("skills"));
	await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
	expect(container.querySelector("pre")?.textContent).toContain("second body");
});

test("a new draft under the name just installed can be decided at once", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	mkdirSync(skills, { recursive: true });
	writeSkill(proposed, "tide", "Read tide tables.", "first draft");
	diskServer(skills, proposed);
	const served = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const answer = await served(input, init);
			if (init?.method === "POST") writeSkill(proposed, "tide", "Read tide tables.", "second draft");
			return answer;
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	await act(async () => button(container, "Install")?.click());
	await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
	const card = container.querySelector(".skill-proposal")!;
	expect(card.textContent).toContain("second draft");
	expect((button(card, "Install update") as HTMLButtonElement).disabled).toBe(false);
});

function wrapFetch(over: (path: string, url: URL) => Response | Promise<Response> | undefined) {
	const base = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			return (await over(url.pathname, url)) ?? base(input, init);
		},
		{ preconnect: realFetch.preconnect },
	);
}

test("an earlier file that fails late does not put its error over the one now shown", async () => {
	const skills = join(home, "skills");
	writeSkill(skills, "weather", "d", "a body", ["b.md", "b body"]);
	diskServer(skills, join(home, "p"));
	let fail = (_: Response) => {};
	wrapFetch((path, url) =>
		path === "/api/app/skills/file" && url.searchParams.get("path") === "SKILL.md"
			? new Promise<Response>((resolve) => {
					fail = resolve;
				})
			: undefined,
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	await act(async () => (container.querySelector(".dt-row") as HTMLElement).click());
	await act(async () => button(container, "b.md")?.click());
	await act(async () => fail(Response.json({ error: "gone" }, { status: 404 })));
	expect(container.querySelector("pre")?.textContent).toBe("b body");
	expect(container.querySelector(".error")).toBeNull();
});

test("while a decision is being made it cannot be made twice, and a failure gives the buttons back", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	mkdirSync(skills, { recursive: true });
	writeSkill(proposed, "tide", "Read tide tables.", "tide body");
	diskServer(skills, proposed);
	const decides: ((r: Response) => void)[] = [];
	wrapFetch((path) =>
		path === "/api/app/skills/decide"
			? new Promise<Response>((resolve) => {
					decides.push(resolve);
				})
			: undefined,
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	const card = () => container.querySelector(".skill-proposal")!;
	await act(async () => button(card(), "Install")?.click());
	expect(card().querySelector('[role="status"]')?.textContent).toBe("Working…");
	await act(async () => button(card(), "Install")?.click());
	await act(async () => button(card(), "Discard")?.click());
	expect(decides).toHaveLength(1);
	await act(async () => decides[0]!(Response.json({ error: "Disk is full." }, { status: 409 })));
	expect(card().querySelector('[role="alert"]')?.textContent).toBe("Disk is full.");
	expect(button(card(), "Install")?.disabled).toBe(false);
	expect(button(card(), "Discard")?.disabled).toBe(false);
});

test("a proposal says when its diff is incomplete or a file is binary, and archived skills stay findable", async () => {
	const skills = join(home, "skills");
	const proposed = join(home, "proposed");
	writeSkill(skills, "weather", "d", "live body", ["icon.bin", "a\u0000b"]);
	writeSkill(proposed, "weather", "d", "new body", ["icon.bin", "a\u0000c"]);
	diskServer(skills, proposed);
	wrapFetch((path) => {
		if (path !== "/api/app/skills") return undefined;
		const listed = listSkills(skills, proposed);
		return Response.json({
			...listed,
			proposed: listed.proposed.map((p) => ({ ...p, truncated: true })),
			archived: [{ skill: "old-tides", dir: "old-tides-1" }],
		});
	});
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />)));
	const card = container.querySelector(".skill-proposal")!;
	expect(card.textContent).toContain("file list truncated — the diff is incomplete");
	const binary = [...card.querySelectorAll(".skill-diff-file")].find((d) => d.textContent?.includes("icon.bin"));
	expect(binary?.textContent).toContain("binary file — no line diff");
	expect(container.textContent).toContain("Archived (1)");
	expect(container.textContent).toContain("old-tides");
});

test("a list that can no longer be refreshed says so, over the list and over an open skill", async () => {
	const skills = join(home, "skills");
	writeSkill(skills, "weather", "d", "a body");
	diskServer(skills, join(home, "p"));
	let broken = false;
	wrapFetch((path) => broken && path === "/api/app/skills" ? Response.json({ error: "disk gone" }, { status: 500 }) : undefined);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<SkillsView token={null} />, store)));
	broken = true;
	await act(async () => store.refresh("skills"));
	expect(container.querySelector(".dtable")).not.toBeNull();
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("Disk gone");
	await act(async () => (container.querySelector(".dt-row") as HTMLElement).click());
	expect(container.querySelector(".prog-title h2")?.textContent).toBe("weather");
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("Disk gone");
});
