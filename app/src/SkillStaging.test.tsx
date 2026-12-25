// Skill invocation staging (ruling 2026-10-21): the composer chip, the
// picker sheet over a faked /api/app/skills, the send's data-skill
// part, and the transcript chip. Mounted with happy-dom; the network
// edge is faked at globalThis.fetch like the other client tests.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import type { UIMessage } from "ai";
import { Composer } from "./chat/Composer.tsx";
import { boxView } from "./chat/MessageBox.tsx";
import { MessageParts } from "./chat/MessageParts.tsx";
import { SkillPickerSheet } from "./SkillPickerSheet.tsx";
import type { SkillPreviewResponse } from "../../src/http/operator-wire.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

const jsonResponse = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("skill chip rendering", () => {
	test("a catalog invocation renders its chip", () => {
		const html = renderToStaticMarkup(
			<MessageParts
				parts={[
					{ type: "data-skill", data: { name: "demo" } } as unknown as UIMessage["parts"][number],
				]}
			/>,
		);
		expect(html).toContain("note-chip");
		expect(html).toContain("Skill · demo");
		expect(html).not.toContain("Temp skill");
	});

	test("a temp invocation names the skill from its staged path", () => {
		const html = renderToStaticMarkup(
			<MessageParts
				parts={[
					{
						type: "data-skill",
						data: {
							url: "https://github.com/anthropics/skills/tree/main/skills/claude-api",
							path: "/goblin/state/skillcache/d/claude-api/SKILL.md",
						},
					} as unknown as UIMessage["parts"][number],
				]}
			/>,
		);
		expect(html).toContain("Temp skill · claude-api (github.com)");
	});

	test("a temp part with an unreadable path degrades to unknown", () => {
		const html = renderToStaticMarkup(
			<MessageParts
				parts={[
					{
						type: "data-skill",
						data: { url: "https://github.com/o/r/tree/main/x", path: "/weird" },
					} as unknown as UIMessage["parts"][number],
				]}
			/>,
		);
		expect(html).toContain("Temp skill · unknown");
	});
});

describe("Composer skill staging", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	const sent: UIMessage["parts"][] = [];
	let installed: string[] = [];
	const realFetch = globalThis.fetch;
	// Per-URL preview queues — a second preview of the same URL can pin
	// a different cache copy, which is a distinct staged ref.
	const previewResponses = new Map<string, SkillPreviewResponse[]>();

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		sent.length = 0;
		installed = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		for (const [name, value] of sdkDomGlobals(win)) installGlobal(name, value);
		installGlobal("localStorage", win.localStorage);
		installGlobal("Event", win.Event);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		// The command primitive's typeahead walks item text through the DOM
		// global NodeFilter; browsers have it, bare bun:test doesn't.
		installGlobal("NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter);
		// The draft-restore effect parks the cursor on the next frame.
		installGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		previewResponses.clear();
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === "/api/app/skills/preview" && init?.method === "POST") {
				const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as {
					url?: string;
				};
				const next = previewResponses.get(body.url ?? "")?.shift();
				return next === undefined
					? Promise.resolve(new Response("no preview", { status: 404 }))
					: Promise.resolve(jsonResponse(next));
			}
			if (url.includes("/api/app/skills")) {
				return Promise.resolve(
					jsonResponse({
						skills: [],
						proposed: [],
						catalog: [
							{
								name: "demo",
								description: "drive demo panes",
								manualOnly: false,
								bodyBytes: 900,
							},
							{
								name: "secret",
								description: "shh",
								manualOnly: true,
								bodyBytes: 10,
							},
						],
					}),
				);
			}
			return Promise.resolve(new Response("not found", { status: 404 }));
		}) as typeof fetch;
	});

	afterEach(async () => {
		// Unmount inside act so a send's scheduled flush lands while the
		// happy-dom globals React's scheduler reads are still installed;
		// happyDOM.close() then drains the MessageChannel it rides.
		if (root !== null) {
			await act(async () => {
				root?.unmount();
				root = null;
			});
		}
		await win.happyDOM.close();
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		installed = [];
		globalThis.fetch = realFetch;
	});

	function ComposerHarness({
		draftRestore = null,
	}: {
		draftRestore?: { messages: UIMessage["parts"][] } | null;
	}) {
		return (
			<Composer
				token={null}
				draftScope="skill-staging"
				busy={false}
				onSend={(parts) => {
					sent.push(parts);
					return true;
				}}
				draftRestore={draftRestore}
			/>
		);
	}

	const q = (sel: string): Element | null => container.querySelector(sel);
	const buttonByLabel = (label: string): Element | null =>
		Array.from(container.querySelectorAll("button")).find(
			(b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label,
		) ?? null;

	test("picker → staged chip → send carries the part and clears the chip", async () => {
		root = createRoot(container);
		act(() => {
			root?.render(<ComposerHarness />);
		});
		const skillBtn = buttonByLabel("Invoke a skill");
		expect(skillBtn).not.toBeNull();
		await act(async () => {
			skillBtn!.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
		});
		// The sheet lists the catalog, manual-only marked.
		await act(async () => {});
		expect(container.textContent).toContain("demo");
		expect(container.textContent).toContain("manual-only");
		const row = Array.from(container.querySelectorAll("button, [role=option]")).find((b) =>
			b.textContent?.includes("demo"),
		);
		expect(row).not.toBeNull();
		await act(async () => {
			row!.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
		});
		// The chip replaced the sheet.
		expect(container.textContent).toContain("demo");
		expect(container.querySelector("[role=dialog]")).toBeNull();
		// Type and send — React's value tracker needs the native setter.
		const editor = boxView(q(".message-box-wrap"));
		expect(editor).toBeDefined();
		await act(async () => {
			const v = editor!;
			v.focus();
			v.dispatch(v.state.tr.insertText("run it", 1));
		});
		await act(async () => {
			editor!.dom.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
			);
		});
		expect(sent).toHaveLength(1);
		const types = sent[0]!.map((p) => p.type);
		expect(types).toContain("data-skill");
		const skillPart = sent[0]!.find((p) => p.type === "data-skill") as { data: unknown };
		expect(skillPart.data).toEqual({ name: "demo", inline: true });
		expect(types[0]).toBe("text");
		// The chip cleared on acceptance.
		expect(container.textContent).not.toContain("Skill · demo");
	});

	test("a send with only a staged skill goes through with no text", async () => {
		root = createRoot(container);
		act(() => {
			root?.render(<ComposerHarness />);
		});
		await act(async () => {
			buttonByLabel("Invoke a skill")!.dispatchEvent(
				new win.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		await act(async () => {});
		const row = Array.from(container.querySelectorAll("button, [role=option]")).find((b) =>
			b.textContent?.includes("demo"),
		)!;
		await act(async () => {
			row.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
		});
		await act(async () => {
			q(".message-box")!.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
			);
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]!.map((p) => p.type)).toEqual(["data-skill"]);
		expect((sent[0]![0] as { data: unknown }).data).toEqual({ name: "demo", inline: true });
	});

	test("a staged skill alone enables Send — a click emits the part and clears the chip", async () => {
		root = createRoot(container);
		act(() => {
			root?.render(<ComposerHarness />);
		});
		await act(async () => {
			buttonByLabel("Invoke a skill")!.dispatchEvent(
				new win.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		await act(async () => {});
		const row = Array.from(container.querySelectorAll("button, [role=option]")).find((b) =>
			b.textContent?.includes("demo"),
		)!;
		await act(async () => {
			row.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
		});
		expect(container.textContent).toContain("demo");
		const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
		expect(sendBtn).not.toBeNull();
		expect(sendBtn!.disabled).toBe(false);
		await act(async () => {
			sendBtn!.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]!.map((p) => p.type)).toEqual(["data-skill"]);
		expect((sent[0]![0] as { data: unknown }).data).toEqual({ name: "demo", inline: true });
		expect(container.querySelector(".goblin-chip")).toBeNull();
	});

	test("Enter in the picker filter does not submit the enclosing composer form", async () => {
		let submits = 0;
		root = createRoot(container);
		act(() => {
			root?.render(
				// The sheet lives inside the composer's <form> — a bare Enter
				// on the filter input is an implicit form submission.
				<form
					onSubmit={(e) => {
						e.preventDefault();
						submits++;
					}}
				>
					<SkillPickerSheet token={null} onClose={() => {}} onStage={() => {}} />
				</form>,
			);
		});
		await act(async () => {});
		const filter = container.querySelector('input[aria-label="Filter skills"]');
		expect(filter).not.toBeNull();
		// A typed filter still narrows the rows while the sheet is open.
		// Native setter + input + keyup — the same sequence the composer
		// tests drive React's controlled inputs with.
		await act(async () => {
			const el = filter as HTMLElement;
			el.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(
				el,
				"dem",
			);
			el.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			el.dispatchEvent(
				new win.KeyboardEvent("keyup", { bubbles: true, key: "d" }) as unknown as Event,
			);
		});
		expect(container.textContent).toContain("demo");
		expect(container.textContent).not.toContain("shh");
		const enter = new win.KeyboardEvent("keydown", {
			key: "Enter",
			bubbles: true,
			cancelable: true,
		});
		await act(async () => {
			filter!.dispatchEvent(enter as unknown as Event);
		});
		expect(enter.defaultPrevented).toBe(true);
		expect(submits).toBe(0);
		expect(sent).toEqual([]);
	});

	test("Enter and Escape that only finish an input method word stage nothing and keep the picker", async () => {
		root = createRoot(container);
		const staged: string[] = [];
		let closed = 0;
		await act(async () => root?.render(<SkillPickerSheet token={null} onClose={() => closed++} onStage={(skill) => staged.push(skill.name)} />));
		await act(async () => {});
		const filter = container.querySelector<HTMLElement>('input[aria-label="Filter skills"]')!;
		await act(async () => {
			filter.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(filter, "dem");
			filter.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			filter.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "d" }) as unknown as Event);
		});
		await act(async () => {});
		for (const key of ["Enter", "Escape"]) {
			await act(async () => {
				filter.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing: true }) as unknown as Event);
			});
			await act(async () => {});
		}
		expect(staged).toEqual([]);
		expect(closed).toBe(0);
	});

	const click = (el: Element) =>
		el.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
	const sendClick = async () => {
		await act(async () => {
			// A submit-button click needs the full mouse-event semantics
			// for happy-dom's form submission.
			container
				.querySelector('button[aria-label="Send"]')!
				.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
	};
	const chipNames = () =>
		[...container.querySelectorAll<HTMLElement>(".goblin-chip")].map((el) => {
			const chip = JSON.parse(el.dataset.goblinChip ?? "{}") as {
				kind?: string;
				ref?: { name?: string; path?: string };
			};
			const name =
				chip.kind === "skill" && chip.ref !== undefined
					? ("name" in chip.ref ? chip.ref.name : chip.ref.path?.split("/").filter(Boolean).at(-2))
					: "";
			return `${chip.kind === "skill" && "name" in (chip.ref ?? {}) ? "Skill" : "Temp skill"} · ${name ?? "unknown"}`;
		});
	const skillParts = (parts: UIMessage["parts"]) =>
		parts.filter((p) => p.type === "data-skill").map((p) => (p as { data: unknown }).data);

	test("the picker opens on its filter and Escape returns focus to its button", async () => {
		root = createRoot(container);
		await act(async () => root?.render(<ComposerHarness />));
		const active = () => (win.document.activeElement as unknown as HTMLElement | null)?.getAttribute("aria-label");
		const opener = container.querySelector<HTMLElement>('button[aria-label="Invoke a skill"]');
		opener?.focus();
		await act(async () => opener?.click());
		expect(active()).toBe("Filter skills");
		await act(async () => {
			win.document.activeElement?.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect(active()).toBe("Invoke a skill");
	});

	test("draft restore preserves repeated skill mentions", async () => {
		root = createRoot(container);
		const payload = [
			{ type: "data-skill", data: { name: "demo" } },
		] as unknown as UIMessage["parts"];
		await act(async () => {
			root?.render(
				<ComposerHarness draftRestore={{ messages: [payload, payload] }} />,
			);
		});
		expect(chipNames()).toEqual(["Skill · demo", "Skill · demo"]);
	}, 2_000);

	test("a cleared send's restored parts re-stage catalog and temp skills for resend", async () => {
		const tempRef = {
			url: "https://github.com/o/r/tree/main/skills/claude-api",
			path: "/goblin/state/skillcache/aa/claude-api/SKILL.md",
		};
		root = createRoot(container);
		act(() => {
			root?.render(<ComposerHarness draftRestore={{ messages: [[
				{ type: "data-skill", data: { name: "demo" } },
				{ type: "data-skill", data: tempRef },
			] as unknown as UIMessage["parts"]] }} />);
		});
		expect(chipNames()).toEqual(["Skill · demo", "Temp skill · claude-api"]);

		// The accepted send clears both chips.
		await sendClick();
		expect(sent).toHaveLength(1);
		expect(skillParts(sent[0]!)).toEqual([{ name: "demo", inline: true }, { ...tempRef, inline: true }]);
		expect(chipNames()).toEqual([]);

		// The cancelled send's parts come back as a draft restore —
		// catalog names by ref, temp names by the staged path's layout.
		await act(async () => {
			root?.render(<ComposerHarness draftRestore={{ messages: [sent[0]!] }} />);
		});
		expect(chipNames()).toEqual(["Skill · demo", "Temp skill · claude-api"]);

		// And the refs resend verbatim — a skill-only send still goes.
		await sendClick();
		expect(sent).toHaveLength(2);
		expect(sent[1]!.map((p) => p.type)).toEqual(["data-skill", "data-skill"]);
		expect(skillParts(sent[1]!)).toEqual([{ name: "demo", inline: true }, { ...tempRef, inline: true }]);
		expect(chipNames()).toEqual([]);
	});

	test("draft restore keeps each skill mention, even when refs repeat", async () => {
		const tempA = { url: "https://a/one", path: "/cache/d1/claude-api/SKILL.md" };
		const tempB = { url: "https://b/two", path: "/cache/d2/claude-api/SKILL.md" };
		const tempC = { url: "https://a/one", path: "/cache/d3/claude-api/SKILL.md" };
		root = createRoot(container);
		act(() => {
			root?.render(<ComposerHarness />);
		});
		const payload = [
			{ type: "data-skill", data: { name: "claude-api" } }, // dup of staged catalog
			{ type: "data-skill", data: tempA }, // dup of staged temp
			{ type: "data-skill", data: tempA }, // repeat of a staged ref
			{ type: "data-skill", data: tempB }, // distinct url+path, same name
			{ type: "data-skill", data: tempB }, // new ref repeated only in the payload
			{ type: "data-skill", data: tempC }, // a's url, another cache path
		] as unknown as UIMessage["parts"];
		await act(async () => {
			root?.render(<ComposerHarness draftRestore={{ messages: [payload] }} />);
		});
		expect(chipNames()).toEqual([
			"Skill · claude-api",
			"Temp skill · claude-api",
			"Temp skill · claude-api",
			"Temp skill · claude-api",
			"Temp skill · claude-api",
			"Temp skill · claude-api",
		]);
		await sendClick();
		expect(skillParts(sent[0]!)).toEqual([
			{ name: "claude-api", inline: true },
			{ ...tempA, inline: true },
			{ ...tempA, inline: true },
			{ ...tempB, inline: true },
			{ ...tempB, inline: true },
			{ ...tempC, inline: true },
		]);
	});

	test("the picker stages same-name refs by reference — catalog, temp urls, and cache paths stay distinct", async () => {
		const previewFor = (url: string, path: string): SkillPreviewResponse => ({
			name: "demo",
			description: "a fetched copy of demo",
			sourceUrl: url,
			path,
			dir: path.slice(0, path.lastIndexOf("/")),
			digest: "d",
			bodyBytes: 100,
			fileCount: 1,
			dirBytes: 100,
			cached: false,
			verdict: { status: "clean", injection: 0, severity: 0 },
		});
		const u1 = "https://github.com/o/r/tree/main/skills/demo";
		const u2 = "https://github.com/x/y/tree/main/skills/demo";
		// u1 previews the same pin twice; u2 re-pins to a new cache copy
		// on its second preview.
		previewResponses.set(u1, [
			previewFor(u1, "/cache/a/demo/SKILL.md"),
			previewFor(u1, "/cache/a/demo/SKILL.md"),
		]);
		previewResponses.set(u2, [
			previewFor(u2, "/cache/b/demo/SKILL.md"),
			previewFor(u2, "/cache/c/demo/SKILL.md"),
		]);
		const stageCatalogRow = async (name: string) => {
			await act(async () => {
				click(buttonByLabel("Invoke a skill")!);
			});
			await act(async () => {});
			const row = Array.from(container.querySelectorAll("button, [role=option]")).find((b) =>
				b.textContent?.includes(name),
			)!;
			await act(async () => {
				click(row);
			});
		};
		const stageTemp = async (url: string) => {
			await act(async () => {
				click(buttonByLabel("Invoke a skill")!);
			});
			await act(async () => {});
			const link = container.querySelector('input[aria-label="GitHub skill URL"]') as HTMLElement;
			await act(async () => {
				// Native setter + input + keyup — the sequence React's
				// controlled inputs need (same as the filter test).
				link.focus();
				Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(
					link,
					url,
				);
				link.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
				link.dispatchEvent(
					new win.KeyboardEvent("keyup", { bubbles: true, key: "x" }) as unknown as Event,
				);
			});
			await act(async () => {
				click(buttonByLabel("Preview")!);
			});
			await act(async () => {
				click(buttonByLabel("Stage it")!);
			});
		};

		root = createRoot(container);
		act(() => {
			root?.render(<ComposerHarness />);
		});
		// The identical catalog ref twice stages once.
		await stageCatalogRow("demo");
		await stageCatalogRow("demo");
		// A temp copy that named itself the same is a different ref —
		// and the same preview staged again is still just one entry.
		await stageTemp(u1);
		await stageTemp(u1);
		// A second source URL, then the same URL re-pinned to another
		// cache path — both distinct refs.
		await stageTemp(u2);
		await stageTemp(u2);
		expect(chipNames()).toEqual([
			"Skill · demo",
			"Skill · demo",
			"Temp skill · demo",
			"Temp skill · demo",
			"Temp skill · demo",
			"Temp skill · demo",
		]);
		await sendClick();
		expect(skillParts(sent[0]!)).toEqual([
			{ name: "demo", inline: true },
			{ name: "demo", inline: true },
			{ url: u1, path: "/cache/a/demo/SKILL.md", inline: true },
			{ url: u1, path: "/cache/a/demo/SKILL.md", inline: true },
			{ url: u2, path: "/cache/b/demo/SKILL.md", inline: true },
			{ url: u2, path: "/cache/c/demo/SKILL.md", inline: true },
		]);
	});
});
