import { afterEach, beforeEach, expect, test, describe } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { parseConfig } from "../../src/config.ts";
import {
	authDefaults,
	transcriptionDefaults,
	transcriptionKinds,
	fetchKinds,
	searchKinds,
} from "../../src/config-schema.ts";
import { SettingsView } from "./SettingsView.tsx";
import type { ConfigPostBody, ProviderModelCatalog } from "../../src/http/operator-wire.ts";
import { sdkDomGlobals } from "./sdkDom.ts";

describe("main branch regressions", () => {
	// The pending service-name departure guard: a half-typed name sits in
	// the card's blur-commit field, outside every serialized field, so the
	// serialized diff can't see it — it must still arm onDirtyChange and
	// hold the autosave. happy-dom mount, fetch faked at globalThis.fetch.

	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let savedBodies: ConfigPostBody[] = [];
	let dirtyLog: boolean[] = [];
	let settingsGate: Promise<void> | null = null;
	let saveStatus = 200;
	let settings: typeof SETTINGS;
	let modelCatalog: ProviderModelCatalog[];
	let secretGate: ReturnType<typeof Promise.withResolvers<void>>;
	let secretPosts: { name: string; value: string }[] = [];
	const realFetch = globalThis.fetch;
	const globals = new Map<string, PropertyDescriptor | undefined>();

	const SETTINGS = parseConfig({
		providers: {
			main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
		},
		model: "main/test",
		operators: [111],
		allowedUsers: [111],
		telegram: { model: "main/test", thinking: "medium" },
	});

	// Every capability off — the client mirrors the server's states map.
	const CAPS = Object.fromEntries(
		[
			"memory",
			"transcription",
			"vision",
			"image",
			"sandbox",
			"scripting",
			"delegation",
			"guest",
			"reviewer",
		].map((k) => [k, { state: "off", hint: null }]),
	);

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/settings" });
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		savedBodies = [];
		dirtyLog = [];
		settingsGate = null;
		saveStatus = 200;
		settings = SETTINGS;
		modelCatalog = [];
		secretGate = Promise.withResolvers<void>();
		secretPosts = [];
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			["getComputedStyle", win.getComputedStyle],
			// The command primitive's typeahead walks item text through the DOM
			// global NodeFilter; browsers have it, bare bun:test doesn't.
			["NodeFilter", (win as unknown as { NodeFilter: unknown }).NodeFilter],
			["IS_REACT_ACT_ENVIRONMENT", true],
		] as const) {
			if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Reflect.set(globalThis, name, value);
		}
		for (const [name, value] of sdkDomGlobals(win)) {
			if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Reflect.set(globalThis, name, value);
		}
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === "/api/app/secrets" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { name: string; value: string };
				secretPosts.push(body);
				return secretGate.promise.then(
					() =>
						new Response(JSON.stringify({ name: body.name }), {
							headers: { "content-type": "application/json" },
						}),
				);
			}
			if (url === "/api/app/settings" && init?.method === "POST") {
				savedBodies.push(JSON.parse(String(init.body)) as ConfigPostBody);
				if (saveStatus !== 200)
					return Promise.resolve(
						new Response(JSON.stringify({ error: "refused" }), {
							status: saveStatus,
							headers: { "content-type": "application/json" },
						}),
					);
				return (settingsGate ?? Promise.resolve()).then(
					() =>
						new Response(JSON.stringify({ ok: true }), {
							headers: { "content-type": "application/json", etag: '"v2"' },
						}),
				);
			}
			if (url === "/api/app/settings")
				return Promise.resolve(
					new Response(
						JSON.stringify({
							config: settings,
							providerKinds: ["openai-compatible", "responses", "openrouter", "codex"],
							searchKinds,
							fetchKinds,
							transcriptionKinds,
							transcriptionDefaults,
							authDefaults,
							authNames: ["main", "groq"],
							authCommandNames: ["pass-managed"],
							serviceNames: {
								brave: "Brave Search",
								jina: "Jina",
								tavily: "Tavily",
								firecrawl: "Firecrawl",
								parallel: "Parallel",
								ddg: "DuckDuckGo",
								local: "Built-in",
								edge: "Edge voices (free)",
								openrouter: "OpenRouter",
								logfare: "Logfare",
								mimo: "Xiaomi MiMo",
								onemin: "1min.AI",
								whistle: "Whistle (on this machine)",
								groq: "Groq",
								openai: "OpenAI",
								codex: "ChatGPT",
							},
							providerPresets: [
								{
									id: "zai",
									name: "Z.ai",
									provider: { kind: "responses", baseUrl: "https://api.z.ai/api/v1", auth: "zai" },
								},
								{
									id: "openrouter",
									name: "OpenRouter",
									provider: { kind: "openrouter", auth: "openrouter" },
								},
							],
							capabilities: CAPS,
							modelCatalog,
						}),
						{ headers: { "content-type": "application/json", etag: '"v1"' } },
					),
				);
			if (url === "/api/app/status")
				return Promise.resolve(
					new Response(
						JSON.stringify({
							version: "0.0.0-test",
							startedAt: "2026-01-01T00:00:00.000Z",
							uptimeSec: 60,
							restartHints: [],
							memory: { state: "off", detail: "", lastRecallAt: null },
							programs: null,
							delegations: null,
						}),
						{ headers: { "content-type": "application/json" } },
					),
				);
			if (url.includes("thinking-levels"))
				return Promise.resolve(
					new Response(JSON.stringify({ levels: ["off", "low", "medium", "high"] }), {
						headers: { "content-type": "application/json" },
					}),
				);
			return Promise.reject(new Error(`unexpected request: ${url}`));
		}) as typeof fetch;
	});

	afterEach(async () => {
		settingsGate = null;
		await act(async () => secretGate.resolve());
		await act(async () => root?.unmount());
		root = null;
		await win.happyDOM.close();
		globalThis.fetch = realFetch;
		for (const [name, descriptor] of globals) {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, descriptor);
		}
		globals.clear();
	});

	const settle = async (ms = 30) => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, ms));
		});
	};
	const waitFor = async (pred: () => boolean, label: string) => {
		for (let i = 0; i < 100; i++) {
			if (pred()) return;
			await settle();
		}
		throw new Error(`timed out waiting for ${label}`);
	};
	const click = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => {
			el?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};
	const typeInto = async (el: Element, value: string) => {
		await act(async () => {
			(el as HTMLElement).focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(
				el,
				value,
			);
			el.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			el.dispatchEvent(
				new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
			);
		});
		await settle();
	};
	const blur = async (el: Element) => {
		await act(async () => {
			el.dispatchEvent(new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event);
		});
		await settle();
	};

	const mount = async () => {
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<SettingsView
					token={null}
					onDirtyChange={(d) => {
						dirtyLog.push(d);
					}}
				/>,
			);
		});
		await waitFor(() => container.querySelector("button.idx") !== null, "settings editor");
	};
	const openSection = async (label: string) => {
		await click(
			[...container.querySelectorAll("button.idx")].find((b) => b.textContent?.includes(label)),
		);
	};
	const openAccounts = async () => {
		await openSection("Accounts & keys");
		expect(container.querySelector(".chain-card")).not.toBeNull();
	};
	// The service name field lives inside the card's Edit disclosure.
	const openEdit = async (name = "main") => {
		await click(container.querySelector(`[aria-label="edit ${name}"]`));
	};
	const nameInput = () =>
		container.querySelector('.chain-card input[aria-label="service name"]') as HTMLInputElement;
	const lastDirty = () => dirtyLog.at(-1);

	for (const [typed, refusal] of [
		["12345x", "Telegram user ids are positive integers."],
		["111", "111 is already on that list."],
	] as const) {
		test(`a refused operator id ${typed} stays in the field to be corrected`, async () => {
			await mount();
			await openSection("Access");
			const field = () => container.querySelector<HTMLInputElement>('input[aria-label="add operator"]')!;
			await typeInto(field(), typed);
			await act(async () => {
				field().dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }) as unknown as Event);
			});
			expect(container.querySelector(".savebar-msg")?.textContent).toBe(refusal);
			expect(field().value).toBe(typed);
			await typeInto(field(), "222");
			await act(async () => {
				field().dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }) as unknown as Event);
			});
			expect(field().value).toBe("");
		});
	}

	test("image model off and on restores the saved size in the next save", async () => {
		settings = parseConfig({
			...SETTINGS,
			image: { model: "main/test", size: "1024x1536" },
		});
		await mount();
		await openSection("Models");
		const imageModel = () =>
			[...container.querySelectorAll("button.valuebtn")].find((b) =>
				b.getAttribute("aria-labelledby") === "imageLabel",
			);
		await click(imageModel());
		await click(button(container.querySelector('[role="dialog"]')!, "Off"));
		await click(imageModel());
		const picker = container.querySelector('[role="dialog"]')!;
		await typeInto(picker.querySelector('input[aria-label="Search models"]')!, "main/test");
		await click(button(picker, "Use “main/test”"));
		await waitFor(
			() => savedBodies.some((body) => body.image !== undefined),
			"image settings save",
		);
		expect(savedBodies.at(-1)?.image).toEqual({ model: "main/test", size: "1024x1536" });
	});

	test("a parked image size survives a reload and the picker's re-enable", async () => {
		settings = parseConfig({
			...SETTINGS,
			parked: { image: { model: "main/test", size: "1024x1536" } },
		});
		await mount();
		await openSection("Models");
		const imageModel = [...container.querySelectorAll("button.valuebtn")].find(
			(b) => b.getAttribute("aria-labelledby") === "imageLabel",
		);
		await click(imageModel);
		const picker = container.querySelector('[role="dialog"]')!;
		await typeInto(picker.querySelector('input[aria-label="Search models"]')!, "main/test");
		await click(button(picker, "Use “main/test”"));
		await waitFor(
			() => savedBodies.some((body) => body.image !== undefined),
			"image settings save",
		);
		expect(savedBodies.at(-1)?.image).toEqual({ model: "main/test", size: "1024x1536" });
	});

	const button = (scope: Element | DocumentFragment | HTMLElement, text: string) =>
		[...scope.querySelectorAll("button")].find((b) => b.textContent === text);
	// KeyStatus's paste box — "Add key"/"Replace" opens the password row.
	const startStore = async (card: Element) => {
		await click(button(card, "Add key") ?? button(card, "Replace"));
		await typeInto(card.querySelector('input[type="password"]')!, "fixture-pending-key");
		await click(button(card, "Store"));
		expect(secretPosts).toHaveLength(1);
	};

	for (const chain of ["search", "fetch"] as const) {
		const kind = chain === "search" ? "brave" : "firecrawl";
		const other = chain === "search" ? "tavily" : "parallel";
		for (const edit of ["remove target", "remove other", "reorder", "add service"]) {
			test(`${chain}: delayed Store preserves ${edit} and the saved chain`, async () => {
				settings = parseConfig({
					...SETTINGS,
					[chain]: [{ kind }, { kind: "jina", auth: "fallback" }],
				});
				await mount();
				await openSection("Web");
				const cards = () => [...container.querySelectorAll(".chain-card")];
				await startStore(cards()[0]!);
				const expected = [
					{ kind, auth: kind },
					{ kind: "jina", auth: "fallback" },
				];
				if (edit === "remove target") {
					await click(cards()[0]!.querySelector('[aria-label="remove"]'));
					expected[0] = { kind, auth: "" } as never;
					expected.splice(0, 1);
				} else if (edit === "remove other") {
					await click(cards()[1]!.querySelector('[aria-label="remove"]'));
					expected.pop();
				} else if (edit === "reorder") {
					await click(cards()[0]!.querySelector('[aria-label="move down"]'));
					expected.reverse();
				} else {
					const select = container.querySelector('select[aria-label="add a service"]')!;
					await act(async () => {
						(select as HTMLSelectElement).value = other;
						select.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
					});
					await settle();
					expected.push({ kind: other } as never);
				}
				await act(async () => secretGate.resolve());
				await settle();
				// The stored key lands on its entry wherever it survived —
				// and a removed entry stays gone.
				await waitFor(() => savedBodies.length > 0 && lastDirty() === false, "updated chain save");
				expect(savedBodies.at(-1)?.[chain]).toEqual(expected);
			});
		}
	}

	for (const edit of ["reorder", "remove target", "edit target"] as const) {
		test(`transcription: delayed Store preserves ${edit} and the saved fallbacks`, async () => {
			settings = parseConfig({
				...SETTINGS,
				transcription: {
					kind: "whistle",
					fallbacks: [{ kind: "groq" }, { kind: "openai", auth: "openai" }],
				},
			});
			await mount();
			await openSection("Voice");
			const cards = () => [...container.querySelectorAll(".chain-card")];
			const modelInput = (card: Element) =>
				card.querySelector<HTMLInputElement>('input[aria-label$="model"]')!;
			await startStore(cards()[0]!);
			const expected = [
				{ kind: "groq" as const, auth: "groq", model: transcriptionDefaults.groq.model as string },
				{
					kind: "openai" as const,
					auth: "openai",
					model: transcriptionDefaults.openai.model as string,
				},
			];
			if (edit === "reorder") {
				await click(cards()[0]!.querySelector('[aria-label="move fallback 1 down"]'));
				expected.reverse();
			} else if (edit === "remove target") {
				await click(cards()[0]!.querySelector('[aria-label="remove fallback 1"]'));
				expected.shift();
			} else {
				await typeInto(modelInput(cards()[0]!), "whisper-turbo");
				expected[0]!.model = "whisper-turbo";
			}
			await act(async () => secretGate.resolve());
			await settle();
			await waitFor(
				() => savedBodies.length > 0 && lastDirty() === false,
				"updated transcription save",
			);
			const transcription = savedBodies.at(-1)?.transcription;
			expect(transcription && transcription.fallbacks).toEqual(expected);
		});
	}

	test("switching the provider protocol clears the pending password before Store", async () => {
		await mount();
		await openAccounts();
		const card = container.querySelector(".chain-card")!;
		await openEdit();
		await click(button(card, "Replace") ?? button(card, "Add key"));
		await typeInto(card.querySelector('input[type="password"]')!, "fixture-brave-key");
		// The protocol switch drops the credential record — the in-flight
		// paste must not land under the new name.
		await act(async () => {
			const select = card.querySelector('select[aria-label="protocol"]') as HTMLSelectElement;
			select.value = "responses";
			select.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await settle();
		expect(card.querySelector('input[type="password"]')).toBeNull();
		expect(secretPosts).toEqual([]);
	});

	test("a completed Store does not re-enable a disabled chain", async () => {
		settings = parseConfig({ ...SETTINGS, search: [{ kind: "brave" }] });
		await mount();
		await openSection("Web");
		await startStore(container.querySelector(".chain-card")!);
		await click(container.querySelector('[aria-label="web search"]'));
		await act(async () => secretGate.resolve());
		await settle();
		// Only the fetch card's Built-in row remains — the search rows are gone.
		const rows = [...container.querySelectorAll(".chain-card")];
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain("Built-in");
		await waitFor(() => savedBodies.length > 0 && lastDirty() === false, "disabled chain save");
		expect(savedBodies.at(-1)?.search).toBe("");
	});

	test("an uncommitted provider name arms the guard and holds the autosave", async () => {
		await mount();
		await openAccounts();
		await openEdit();
		expect(lastDirty()).toBe(false);
		await typeInto(nameInput(), "renamed");
		expect(lastDirty()).toBe(true);
		expect(container.textContent).toContain("provider name (still editing)");
		// The typed name reached no model reference — the card still lists
		// the committed name's referrers — and nothing was written.
		expect(container.querySelector(".chain-card")?.textContent).toContain(
			"Used by app default model",
		);
		// A serialized edit alongside the pending name would normally
		// autosave — the pending flag alone must hold the write. The kind
		// select, not an input: focusing another field would blur-commit
		// the name and end the very state under test.
		await act(async () => {
			const select = container.querySelector(
				'.chain-card select[aria-label="protocol"]',
			) as HTMLSelectElement;
			select.value = "responses";
			select.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await settle();
		// Well past the 800ms autosave debounce: the held name must not
		// let the old baseline write itself over the pending draft.
		await settle(1000);
		expect(savedBodies).toHaveLength(0);
		expect(lastDirty()).toBe(true);
		// Backtracking to the committed name disarms without a blur — and
		// the held serialized edit finally writes itself.
		await typeInto(nameInput(), "main");
		expect(lastDirty()).toBe(true); // serialized edit still dirty
		await waitFor(() => savedBodies.length > 0, "the held edit to write once the name disarms");
		// The protocol switch cleared the old record — a blank auth
		// materializes to the provider's own name.
		expect(savedBodies.at(-1)?.providers["main"]).toEqual({
			kind: "responses",
			baseUrl: "https://api.example.test",
			auth: "main",
		});
		await waitFor(() => lastDirty() === false, "the guard to clear after the ack");
	});

	test("a committed rename writes itself and the guard clears only after the ack", async () => {
		settings = parseConfig({
			providers: {
				main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
			},
			model: "main/test",
			favorites: ["main/x"],
			pickerModels: ["main/test", "main/x"],
			customModels: ["main/custom"],
			operators: [111],
			allowedUsers: [111],
			telegram: { model: "main/test", thinking: "medium" },
		});
		await mount();
		await openAccounts();
		await openEdit();
		await typeInto(nameInput(), "primary");
		expect(lastDirty()).toBe(true);
		const gate = Promise.withResolvers<void>();
		settingsGate = gate.promise;
		await blur(nameInput());
		// Blur committed: the flag is now serialized dirty, the debounce
		// re-armed, and the write goes out with the renamed provider key.
		await waitFor(() => savedBodies.length > 0, "the rename save");
		expect(savedBodies.at(-1)?.providers["primary"]).toEqual({
			kind: "openai-compatible",
			baseUrl: "https://api.example.test",
			auth: "fixture",
		});
		expect(savedBodies.at(-1)?.providers["main"]).toBeUndefined();
		expect(savedBodies.at(-1)?.model).toBe("primary/test");
		expect(savedBodies.at(-1)?.telegram.model).toBe("primary/test");
		expect(savedBodies.at(-1)?.favorites).toEqual(["primary/x"]);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["primary/test", "primary/x"]);
		expect(savedBodies.at(-1)?.customModels).toEqual(["primary/custom"]);
		expect(savedBodies.at(-1)?.renamedProviders).toEqual({ main: "primary" });
		// The write is still in flight — the guard stays armed until the
		// ack lands the new baseline.
		expect(lastDirty()).toBe(true);
		await act(async () => {
			gate.resolve();
		});
		await waitFor(() => lastDirty() === false, "the guard to clear after the ack");
		expect(container.textContent).not.toContain("unsaved");
		await click(
			[...container.querySelectorAll("button.snav")].find((b) => b.textContent?.includes("System")),
		);
		await click(
			[...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === "debug",
			),
		);
		await waitFor(() => savedBodies.length > 1, "the follow-up save");
		expect(savedBodies.at(-1)?.renamedProviders).toBeUndefined();
	});

	test("a rename re-points the already-loaded catalog in the picker", async () => {
		modelCatalog = [
			{
				provider: "main",
				models: [
					{ id: "test", name: "Test Model", releaseDate: "2026-01-01" },
					{ id: "other", name: "Other Model", releaseDate: "2026-01-01" },
				],
			},
		];
		await mount();
		await openAccounts();
		await openEdit();
		await typeInto(nameInput(), "primary");
		await blur(nameInput());
		await waitFor(() => savedBodies.length > 0, "the rename save");
		await click(
			[...container.querySelectorAll("button.snav")].find((b) => b.textContent?.includes("Models")),
		);
		await click(container.querySelector('[aria-labelledby="appModelLabel"]'));
		const sheet = container.querySelector(".msheet")!;
		const rows = [...sheet.querySelectorAll("button.mrow")];
		expect(rows.some((b) => b.textContent?.includes("primary/other"))).toBe(true);
		expect(rows.some((b) => b.textContent?.includes("main/other"))).toBe(false);
	});

	test("removing a provider stops the picker offering its catalog models", async () => {
		settings = parseConfig({
			providers: {
				main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
				alt: { kind: "openai-compatible", baseUrl: "https://alt.example.test", auth: "fixture" },
			},
			model: "main/test",
			operators: [111],
			allowedUsers: [111],
			telegram: { model: "main/test", thinking: "medium" },
		});
		modelCatalog = [
			{
				provider: "main",
				models: [
					{ id: "test", name: "Test Model", releaseDate: "2026-01-01" },
					{ id: "other", name: "Other Model", releaseDate: "2026-01-01" },
				],
			},
			{
				provider: "alt",
				models: [{ id: "test", name: "Alt Test", releaseDate: "2026-01-01" }],
			},
		];
		await mount();
		await openAccounts();
		await click(container.querySelector('[aria-label="remove main"]'));
		await click(
			[...container.querySelectorAll("button.snav")].find((b) => b.textContent?.includes("Models")),
		);
		await click(container.querySelector('[aria-labelledby="appModelLabel"]'));
		const sheet = container.querySelector(".msheet")!;
		const rows = [...sheet.querySelectorAll("button.mrow")];
		expect(rows.some((b) => b.textContent?.includes("alt/test"))).toBe(true);
		expect(rows.some((b) => b.textContent?.includes("main/other"))).toBe(false);
	});

	test("removing a provider deletes its models from favorites, the chat list and custom models", async () => {
		settings = parseConfig({
			providers: {
				main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
				alt: { kind: "openai-compatible", baseUrl: "https://alt.example.test", auth: "fixture" },
			},
			model: "alt/test",
			favorites: ["main/x", "alt/y"],
			pickerModels: ["main/test", "alt/test"],
			customModels: ["main/custom"],
			operators: [111],
			allowedUsers: [111],
			telegram: { model: "alt/test", thinking: "medium" },
		});
		await mount();
		await openAccounts();
		await click(container.querySelector('[aria-label="remove main"]'));
		await waitFor(() => savedBodies.length > 0, "the removal save");
		expect(savedBodies.at(-1)?.providers["main"]).toBeUndefined();
		expect(savedBodies.at(-1)?.favorites).toEqual(["alt/y"]);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["alt/test"]);
		expect(savedBodies.at(-1)?.customModels).toEqual([]);
	});

	test("a rename to a name with a slash is refused and saves nothing", async () => {
		await mount();
		await openAccounts();
		await openEdit();
		await typeInto(nameInput(), "alt/custom");
		await blur(nameInput());
		expect(container.textContent).toContain("Service names can't contain a slash.");
		await new Promise((resolve) => setTimeout(resolve, 900));
		expect(savedBodies).toEqual([]);
	});

	test("remove then add reusing the id posts no renamedProviders", async () => {
		settings = parseConfig({
			providers: {
				alt: { kind: "openai-compatible", baseUrl: "https://alt.example.test", auth: "fixture" },
				main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
			},
			model: "alt/test",
			favorites: ["main/x", "alt/y"],
			operators: [111],
			allowedUsers: [111],
			telegram: { model: "alt/test", thinking: "medium" },
		});
		await mount();
		await openAccounts();
		await click(container.querySelector('[aria-label="remove main"]'));
		await waitFor(() => savedBodies.length > 0, "the removal save");
		expect(savedBodies.at(-1)?.renamedProviders).toBeUndefined();
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "+ Add model service"),
		);
		await act(async () => {
			const sel = container.querySelector('select[aria-label="add a service"]') as HTMLSelectElement;
			sel.value = "zai";
			sel.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await settle();
		await waitFor(() => savedBodies.length > 1, "the add save");
		expect(savedBodies.at(-1)?.providers["zai"]).toBeDefined();
		expect(savedBodies.at(-1)?.renamedProviders).toBeUndefined();
	});

	test("remove then add while a save is in flight posts no renamedProviders", async () => {
		settings = parseConfig({
			providers: {
				alt: { kind: "openai-compatible", baseUrl: "https://alt.example.test", auth: "fixture" },
				main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
			},
			model: "alt/test",
			favorites: ["main/x", "alt/y"],
			operators: [111],
			allowedUsers: [111],
			telegram: { model: "alt/test", thinking: "medium" },
		});
		await mount();
		const gate = Promise.withResolvers<void>();
		settingsGate = gate.promise;
		await click(
			[...container.querySelectorAll("button.snav")].find((b) => b.textContent?.includes("System")),
		);
		await click(
			[...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === "debug",
			),
		);
		await waitFor(() => savedBodies.length > 0, "the held save");
		await click(
			[...container.querySelectorAll("button.snav")].find((b) => b.textContent?.includes("Accounts")),
		);
		await click(container.querySelector('[aria-label="remove main"]'));
		await act(async () => gate.resolve());
		await click(
			[...container.querySelectorAll("button")].find((b) => b.textContent === "+ Add model service"),
		);
		await act(async () => {
			const sel = container.querySelector('select[aria-label="add a service"]') as HTMLSelectElement;
			sel.value = "zai";
			sel.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
		});
		await waitFor(
			() => savedBodies.at(-1)?.providers["zai"] !== undefined,
			"the add save",
		);
		expect(savedBodies.at(-1)?.providers["main"]).toBeUndefined();
		expect(savedBodies.at(-1)?.providers["zai"]).toBeDefined();
		expect(savedBodies.every((b) => b.renamedProviders === undefined)).toBe(true);
	});

	test("a refused rename save posts renamedProviders again on retry", async () => {
		await mount();
		await openAccounts();
		await openEdit();
		await typeInto(nameInput(), "primary");
		saveStatus = 422;
		await blur(nameInput());
		await waitFor(() => savedBodies.length > 0, "the refused rename save");
		expect(savedBodies.at(-1)?.renamedProviders).toEqual({ main: "primary" });
		await waitFor(
			() => [...container.querySelectorAll("button")].some((b) => b.textContent === "Retry"),
			"the retry button",
		);
		saveStatus = 200;
		await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Retry"));
		await waitFor(() => savedBodies.length > 1, "the retry save");
		expect(savedBodies.at(-1)?.renamedProviders).toEqual({ main: "primary" });
		await waitFor(() => lastDirty() === false, "the guard to clear after the ack");
	});

	test("an invalid or unchanged commit restores the name and disarms", async () => {
		await mount();
		await openAccounts();
		await openEdit();
		// Whitespace-only: commit rejects, the draft restores, pending clears.
		await typeInto(nameInput(), "   ");
		expect(lastDirty()).toBe(true);
		await blur(nameInput());
		expect(nameInput().value).toBe("main");
		expect(lastDirty()).toBe(false);
		expect(container.textContent).toContain("Every provider needs a name.");
		await settle(900);
		expect(savedBodies).toHaveLength(0);
		// Re-typing the committed name is a no-op commit.
		await typeInto(nameInput(), "main");
		expect(lastDirty()).toBe(false);
		await blur(nameInput());
		expect(lastDirty()).toBe(false);
		await settle(900);
		expect(savedBodies).toHaveLength(0);
	});

	test("removing the provider clears its pending flag — serialized dirty is all that remains", async () => {
		settings = parseConfig({
			providers: {
				main: { kind: "openai-compatible", baseUrl: "https://api.example.test", auth: "fixture" },
				alt: { kind: "openai-compatible", baseUrl: "https://alt.example.test", auth: "fixture" },
			},
			model: "main/test",
			operators: [111],
			allowedUsers: [111],
			telegram: { model: "main/test", thinking: "medium" },
		});
		modelCatalog = [{ provider: "alt", models: [{ id: "test", name: "Alt Test", releaseDate: "2026-01-01" }] }];
		await mount();
		await openAccounts();
		await openEdit();
		await typeInto(nameInput(), "ghost");
		expect(lastDirty()).toBe(true);
		await click(container.querySelector('[aria-label="remove main"]'));
		// The card is gone and its flag cleared — a stuck pending flag would
		// gate the autosave forever; the removal write itself is the proof.
		expect(container.querySelector('[aria-label="remove main"]')).toBeNull();
		expect(container.textContent).not.toContain("Removed — still referenced");
		expect(container.textContent).not.toContain("still editing");
		expect(container.textContent).toContain(
			'App default model and Telegram model still use "main", which is no longer a model service — pick new models.',
		);
		await settle(900);
		expect(savedBodies).toHaveLength(0);
		await click(
			[...container.querySelectorAll("button.snav")].find((b) => b.textContent?.includes("Models")),
		);
		await click(container.querySelector('[aria-labelledby="appModelLabel"]'));
		const appSheet = container.querySelector(".msheet");
		await click(
			[...appSheet!.querySelectorAll("button.mrow")].find((b) =>
				b.textContent?.includes("alt/test"),
			),
		);
		expect(container.textContent).toContain(
			'Telegram model still uses "main", which is no longer a model service — pick a new model.',
		);
		await settle(900);
		expect(savedBodies).toHaveLength(0);
		await click(container.querySelector('[aria-labelledby="tgModelLabel"]'));
		const tgSheet = container.querySelector(".msheet");
		await click(
			[...tgSheet!.querySelectorAll("button.mrow")].find((b) =>
				b.textContent?.includes("alt/test"),
			),
		);
		expect(container.textContent).not.toContain("no longer a model service");
		await waitFor(() => savedBodies.length > 0, "the removal save");
		await waitFor(() => lastDirty() === false, "the guard to clear after the ack");
		expect(savedBodies.at(-1)?.providers["main"]).toBeUndefined();
		expect(savedBodies.at(-1)?.model).toBe("alt/test");
		expect(savedBodies.at(-1)?.telegram.model).toBe("alt/test");
	});

	test("the model sheet searches the catalog by name and picks without typing an id", async () => {
		settings = parseConfig({ ...SETTINGS, favorites: ["main/favorite"] });
		modelCatalog = [
			{
				provider: "main",
				models: [
					{ id: "test", name: "Test Model", releaseDate: "2026-01-01" },
					{ id: "friendly-id", name: "Friendly Flash", releaseDate: "2026-02-01" },
				],
			},
		];
		await mount();
		await openSection("Models");
		await click(container.querySelector('[aria-labelledby="appModelLabel"]'));
		const sheet = container.querySelector(".msheet");
		expect(sheet).not.toBeNull();
		expect(sheet?.textContent).toContain("main/favorite");
		expect(sheet?.textContent).toContain("Friendly Flash");
		await typeInto(sheet!.querySelector('input[aria-label="Search models"]')!, "flash");
		const rows = [...sheet!.querySelectorAll("button.mrow")];
		expect(rows.some((b) => b.textContent?.includes("main/friendly-id"))).toBe(true);
		await click(rows.find((b) => b.textContent?.includes("main/friendly-id")));
		await waitFor(() => savedBodies.length > 0, "the catalog pick to save");
		expect(savedBodies.at(-1)?.model).toBe("main/friendly-id");
	});

	test("the model sheet still accepts a typed ref the catalog does not know", async () => {
		await mount();
		await openSection("Models");
		await click(container.querySelector('[aria-labelledby="appModelLabel"]'));
		const sheet = container.querySelector(".msheet")!;
		await typeInto(sheet.querySelector('input[aria-label="Search models"]')!, "main/new-model");
		expect(sheet.textContent).toContain("Not in the catalog");
		const use = [...sheet.querySelectorAll("button.mrow")].find((b) =>
			b.textContent?.includes("main/new-model"),
		);
		expect(use).toBeTruthy();
		await click(use);
		await waitFor(() => savedBodies.length > 0, "the typed ref to save");
		expect(savedBodies.at(-1)?.model).toBe("main/new-model");
	});

	test("a fully typed ref rides the Use row over a catalog row that only contains it", async () => {
		settings = parseConfig({ ...SETTINGS, favorites: ["main/glm-5.3"] });
		modelCatalog = [
			{
				provider: "main",
				models: [{ id: "glm-5.3", name: "GLM 5.3", releaseDate: "2026-01-01" }],
			},
		];
		await mount();
		await openSection("Models");
		await click(container.querySelector('[aria-labelledby="appModelLabel"]'));
		const sheet = container.querySelector(".msheet")!;
		const input = sheet.querySelector('input[aria-label="Search models"]')!;
		await typeInto(input, "main/glm-5");
		// main/glm-5.3 leads the favorites and the catalog on a substring
		// hit — the typed ref gets its own row, and pressing it saves the
		// ref as typed, not the longer match.
		const use = [...sheet.querySelectorAll("button.mrow")].find((b) =>
			b.textContent?.includes("Use “main/glm-5”"),
		);
		expect(use).toBeTruthy();
		await click(use);
		await waitFor(() => savedBodies.length > 0, "the Use-row pick to save");
		expect(savedBodies.at(-1)?.model).toBe("main/glm-5");
	});

	test("the value buttons show the catalog's friendly name over the ref", async () => {
		modelCatalog = [
			{
				provider: "main",
				models: [{ id: "test", name: "Test Model", releaseDate: "2026-01-01" }],
			},
		];
		await mount();
		await openSection("Models");
		const btn = container.querySelector('[aria-labelledby="appModelLabel"]');
		expect(btn?.textContent).toContain("Test Model");
		expect(btn?.textContent).toContain("main/test");
	});

	test("the picker card lists the catalog and materializes the curated list on a toggle", async () => {
		settings = parseConfig({ ...SETTINGS, favorites: ["main/fav-a"] });
		modelCatalog = [
			{
				provider: "main",
				models: [{ id: "fav-b", name: "Fav Beta", releaseDate: "2026-01-01" }],
			},
		];
		await mount();
		await openSection("Models");
		const card = [...container.querySelectorAll(".card")].find((c) =>
			c.querySelector('input[aria-label="Filter models"]'),
		);
		expect(card).toBeTruthy();
		const list = card?.querySelector('[role="region"][aria-label="Chat picker models"]');
		expect(list?.getAttribute("tabindex")).toBe("0");
		expect(list?.querySelectorAll(".pk-row")).toHaveLength(2);
		expect(list?.querySelector('input[aria-label="Filter models"]')).toBeNull();
		// Uncurated: the whole catalog enabled, stars floated first.
		expect(card?.textContent).toContain("2 models · 0 hidden");
		const following = [...container.querySelectorAll("h2")].map((h) => h.textContent);
		expect(following.indexOf("Default models")).toBeGreaterThan(following.indexOf("Chat picker"));
		expect(card?.textContent).toContain("your default models below stay as they are");
		const names = [...card!.querySelectorAll(".pk-row .fav-name")].map((n) => n.textContent);
		expect(names).toEqual(["main/fav-a", "Fav Beta"]);
		// Toggling a model off materializes the list in display order —
		// a plain save never pins it.
		await click(card?.querySelector('[aria-label="hide main/fav-b from the picker"]'));
		await waitFor(
			() => savedBodies.at(-1)?.pickerModels !== undefined,
			"the materializing save",
		);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["main/fav-a"]);
		expect(savedBodies.at(-1)?.favorites).toEqual(["main/fav-a"]);
		expect(card?.textContent).toContain("Hidden from picker");
		expect(list?.textContent).toContain("Hidden from picker");
		// Disable all empties the membership; the hidden row re-enables.
		await click(card?.querySelector(".pk-toolbtn"));
		await waitFor(() => savedBodies.at(-1)?.pickerModels?.length === 0, "the disable-all save");
		await click(card?.querySelector('[aria-label="show main/fav-b in the picker"]'));
		await waitFor(
			() => savedBodies.at(-1)?.pickerModels?.length === 1,
			"the re-enable save",
		);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["main/fav-b"]);
	});

	test("the picker card starts from a saved list: stars float, customs join, rows reorder", async () => {
		settings = parseConfig({
			...SETTINGS,
			favorites: ["main/fav-a"],
			pickerModels: ["main/fav-b"],
		});
		modelCatalog = [
			{
				provider: "main",
				models: [{ id: "fav-b", name: "Fav Beta", releaseDate: "2026-01-01" }],
			},
		];
		await mount();
		await openSection("Models");
		const card = [...container.querySelectorAll(".card")].find((c) =>
			c.querySelector('input[aria-label="Filter models"]'),
		);
		expect(card).toBeTruthy();
		// The star on a hidden favorite keeps glowing under Hidden.
		expect(card?.textContent).toContain("2 models · 1 hidden");
		expect(card?.querySelector('[aria-label="unfavorite main/fav-a"]')).not.toBeNull();
		// A custom ref joins the enabled rows.
		await click(
			[...card!.querySelectorAll("button")].find((b) => b.textContent === "+ Add custom model"),
		);
		await typeInto(card!.querySelector('input[aria-label="Custom model ref"]')!, "main/custom-x");
		await click([...card!.querySelectorAll("button")].find((b) => b.textContent === "Add"));
		await waitFor(
			() => savedBodies.at(-1)?.pickerModels?.includes("main/custom-x") === true,
			"the custom save",
		);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["main/fav-b", "main/custom-x"]);
		// Arrows reorder the enabled rows (no star crossing the boundary).
		await click(card?.querySelector('[aria-label="move main/fav-b down"]'));
		await waitFor(
			() => savedBodies.at(-1)?.pickerModels?.[0] === "main/custom-x",
			"the reorder save",
		);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["main/custom-x", "main/fav-b"]);
	});

	test("hiding and disabling preserves custom refs; only × forgets them", async () => {
		settings = parseConfig({
			...SETTINGS,
			pickerModels: ["main/fav-b", "main/custom-x"],
			customModels: ["main/custom-x"],
		});
		modelCatalog = [
			{
				provider: "main",
				models: [{ id: "fav-b", name: "Fav Beta", releaseDate: "2026-01-01" }],
			},
		];
		await mount();
		await openSection("Models");
		const card = [...container.querySelectorAll(".card")].find((c) =>
			c.querySelector('input[aria-label="Filter models"]'),
		);
		expect(card?.textContent).toContain("2 models · 0 hidden");
		// Hiding a custom moves the row to Hidden and keeps its inventory
		// entry — membership and inventory are different lists.
		await click(card?.querySelector('[aria-label="hide main/custom-x from the picker"]'));
		await waitFor(
			() => savedBodies.at(-1)?.pickerModels?.length === 1,
			"the hide save",
		);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["main/fav-b"]);
		expect(savedBodies.at(-1)?.customModels).toEqual(["main/custom-x"]);
		expect(card?.textContent).toContain("Hidden from picker");
		// Re-enabling needs no retyping.
		await click(card?.querySelector('[aria-label="show main/custom-x in the picker"]'));
		await waitFor(
			() => savedBodies.at(-1)?.pickerModels?.length === 2,
			"the re-enable save",
		);
		expect(savedBodies.at(-1)?.pickerModels).toEqual(["main/fav-b", "main/custom-x"]);
		// Disable all empties membership, keeps the inventory.
		await click(card?.querySelector(".pk-toolbtn"));
		await waitFor(
			() => savedBodies.at(-1)?.pickerModels?.length === 0,
			"the disable-all save",
		);
		expect(savedBodies.at(-1)?.customModels).toEqual(["main/custom-x"]);
		expect(card?.querySelector('[aria-label="show main/custom-x in the picker"]')).not.toBeNull();
		await click(card?.querySelector('[aria-label="remove main/custom-x"]'));
		await waitFor(
			() => savedBodies.at(-1)?.customModels?.length === 0,
			"the removal save",
		);
		expect(savedBodies.at(-1)?.customModels).toEqual([]);
		expect(savedBodies.at(-1)?.pickerModels).toEqual([]);
	});

	test("custom refs take any splitModelRef shape; a stray keeps its inventory on hide", async () => {
		settings = parseConfig({
			...SETTINGS,
			favorites: ["main/Fav-B"],
			pickerModels: ["gone/custom"],
		});
		modelCatalog = [
			{
				provider: "main",
				models: [{ id: "fav-b", name: "Fav Beta", releaseDate: "2026-01-01" }],
			},
		];
		await mount();
		await openSection("Models");
		const card = [...container.querySelectorAll(".card")].find((c) =>
			c.querySelector('input[aria-label="Filter models"]'),
		);
		// The star mutates the STORED spelling — the row shows the
		// catalog's casing, unfavorite compares exactly.
		const star = card?.querySelector('[aria-label="unfavorite main/Fav-B"]');
		expect(star).not.toBeNull();
		await click(star);
		await waitFor(() => savedBodies.at(-1)?.favorites?.length === 0, "the unstar save");
		expect(savedBodies.at(-1)?.favorites).toEqual([]);
		// A pickerModels ref whose provider is gone promotes into the
		// inventory when hidden — the row survives to be re-enabled.
		await click(card?.querySelector('[aria-label="hide gone/custom from the picker"]'));
		await waitFor(
			() => savedBodies.at(-1)?.customModels?.includes("gone/custom") === true,
			"the hide save",
		);
		expect(savedBodies.at(-1)?.pickerModels).toEqual([]);
		expect(card?.querySelector('[aria-label="show gone/custom in the picker"]')).not.toBeNull();
		// Namespaced ids — slashes inside the model id — are accepted.
		await click(
			[...card!.querySelectorAll("button")].find((b) => b.textContent === "+ Add custom model"),
		);
		await typeInto(
			card!.querySelector('input[aria-label="Custom model ref"]')!,
			"openrouter/anthropic/claude-sonnet-4.5",
		);
		await click([...card!.querySelectorAll("button")].find((b) => b.textContent === "Add"));
		await waitFor(
			() =>
				savedBodies
					.at(-1)
					?.customModels?.includes("openrouter/anthropic/claude-sonnet-4.5") === true,
			"the custom save",
		);
		// A bare id with no provider is refused with a notice, not a save.
		await click(
			[...card!.querySelectorAll("button")].find((b) => b.textContent === "+ Add custom model"),
		);
		await typeInto(card!.querySelector('input[aria-label="Custom model ref"]')!, "no-provider");
		await click([...card!.querySelectorAll("button")].find((b) => b.textContent === "Add"));
		expect(container.textContent).toContain("provider/model-id ref");
		expect(savedBodies.at(-1)?.customModels).not.toContain("no-provider");
	});
});

describe("quiet harbor regressions", () => {
	// The settings save flow at its boundary (SettingsView + api.ts over a
	// faked fetch): an edit debounces into one POST; success rebaselines; a
	// 422 surfaces the server's message with a retry button; a 409 (stale
	// etag) refuses retry — only reload helps; and a failed signature is
	// never re-fired by the debounce.

	const SETTINGS_BODY = {
		config: {
			providers: {},
			model: "m",
			titleModel: "",
			favorites: [],
			thinking: "medium",
			tts: false,
			operators: [1],
			allowedUsers: [1],
			telegram: {
				model: "m",
				thinking: "medium",
				apiRoot: "",
				dmGapMinutes: 45,
				richReplies: true,
				showReasoning: false,
			},
			publicUrl: "",
			http: { port: 8787 },
			logLevel: "info",
		},
		providerKinds: ["openai-compatible", "responses", "openrouter", "codex"],
		searchKinds: searchKinds,
		fetchKinds: fetchKinds,
		transcriptionKinds,
		transcriptionDefaults,
		authDefaults,
		authNames: [],
		modelCatalog: [],
	};

	// Skew fixture: trDefaults as an old server answers it — defaults for
	// every transcription kind except onemin (the kind list still offers
	// it, so the client can pick or load config naming it).
	const trDefaultsNoOnemin = Object.fromEntries(
		Object.entries(transcriptionDefaults).filter(([k]) => k !== "onemin"),
	);

	const json = (body: unknown, init: { status?: number; etag?: string } = {}): Response =>
		new Response(JSON.stringify(body), {
			status: init.status ?? 200,
			headers: {
				"content-type": "application/json",
				...(init.etag !== undefined ? { etag: init.etag } : {}),
			},
		});

	describe("SettingsView save flow", () => {
		let win: Window;
		let container: HTMLElement;
		let root: Root | null = null;
		let installed: string[] = [];
		const realFetch = globalThis.fetch;

		const installGlobal = (name: string, value: unknown) => {
			Reflect.set(globalThis, name, value);
			installed.push(name);
		};

		// The POST script: each queued entry is a Response or an async gate;
		// requests records every wire hit.
		let posts: Request[] = [];
		let postScript: Array<Response | (() => Promise<Response>)> = [];
		// The GET body is mutable per test — version-skew fixtures shape it.
		let settingsResponse: unknown = SETTINGS_BODY;
		let holdPromptSummary = false;
		let resolvePromptSummary: ((response: Response) => void) | null = null;
		let rejectPromptSummary: ((reason?: unknown) => void) | null = null;

		beforeEach(() => {
			win = new Window({ url: "http://localhost/app/settings" });
			const div = win.document.createElement("div");
			win.document.body.appendChild(div);
			container = div as unknown as HTMLElement;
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
			Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
			posts = [];
			postScript = [];
			settingsResponse = SETTINGS_BODY;
			holdPromptSummary = false;
			resolvePromptSummary = null;
			rejectPromptSummary = null;
			globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const req = new Request(new URL(String(input), "http://localhost"), init);
				const url = new URL(req.url);
				if (req.method === "POST" && new URL(req.url).pathname === "/api/app/settings") {
					posts.push(req);
					const next = postScript.shift() ?? json({ ok: true }, { etag: '"v2"' });
					return typeof next === "function" ? next() : next;
				}
				if (url.pathname === "/api/app/prompt-inputs" && url.searchParams.get("summary") === "1") {
					if (holdPromptSummary) {
						return new Promise<Response>((resolve, reject) => {
							resolvePromptSummary = resolve;
							rejectPromptSummary = reject;
						});
					}
					return json({ untrusted: 0, total: 1 });
				}
				if (url.pathname === "/api/app/prompt-inputs") {
					return json({
						inputs: [{
							key: "/workspace/USER.md",
							label: "USER.md",
							group: "Goblin",
							text: "User fixture",
							sha256: "a".repeat(64),
							trust: "untrusted",
							origins: ["unknown"],
						}],
						allTrusted: false,
					});
				}
				return json(settingsResponse, { etag: '"v1"' });
			}) as typeof fetch;
		});

		afterEach(async () => {
			if (root !== null) {
				await act(async () => {
					root?.unmount();
				});
				root = null;
			}
			await win.happyDOM.close();
			globalThis.fetch = realFetch;
			Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
			for (const name of installed) Reflect.deleteProperty(globalThis, name);
			installed = [];
		});

		const tick = (ms = 50) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

		async function mount(): Promise<void> {
			await act(async () => {
				root = createRoot(container);
				root.render(<SettingsView token="tok" />);
			});
			await tick(120);
		}

		const savebar = () => container.querySelector(".savebar-msg")?.textContent ?? "";
		const retryButton = () =>
			[...container.querySelectorAll("button")].find((b) => b.textContent === "Retry");

		// Log level lives in System; the seg flips an ordinary autosaved field.
		async function editLogLevel(): Promise<void> {
			const nav = [...container.querySelectorAll("button")].find((b) =>
				b.textContent?.includes("System"),
			);
			if (nav === undefined) throw new Error("System section button not found");
			await act(async () => {
				nav.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			const debug = [...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === "debug",
			);
			if (debug === undefined) throw new Error("Debug log-level button not found");
			await act(async () => {
				debug.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
		}

		test("a valid edit debounces into one POST and the savebar confirms", async () => {
			await mount();
			expect(savebar()).toBe("");
			await editLogLevel();
			await tick(120); // under the 800ms debounce — nothing yet
			expect(posts).toHaveLength(0);
			expect(savebar()).toContain("Unsaved");
			await tick(900);
			expect(posts).toHaveLength(1);
			expect(posts[0]!.headers.get("if-match")).toBe('"v1"');
			expect(posts[0]!.headers.get("authorization")).toBe("Bearer tok");
			expect(savebar()).toBe("Saved.");
			// Baseline flipped — the unsaved pill is gone.
			expect(container.textContent).not.toContain("unsaved");
		});

		test("a 422 surfaces the server's message and keeps the retry button", async () => {
			postScript.push(json({ error: "operators may not be empty" }, { status: 422 }));
			await mount();
			await editLogLevel();
			await tick(950);
			expect(posts).toHaveLength(1);
			expect(savebar()).toBe("operators may not be empty");
			expect(retryButton()).toBeTruthy();
			await act(async () => {
				retryButton()!.dispatchEvent(
					new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
				);
			});
			await tick(120);
			expect(posts).toHaveLength(2);
			expect(savebar()).toBe("Saved.");
		});

		test("a late summary cannot replace the count from the loaded prompt list", async () => {
			holdPromptSummary = true;
			await mount();
			const review = [...container.querySelectorAll("button")].find((button) =>
				button.textContent?.includes("Prompt review"),
			);
			if (review === undefined) throw new Error("prompt review settings entry was not rendered");
			await act(async () => {
				review.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			await tick(120);
			expect(review?.textContent).toContain("1 not trusted");
			await act(async () => {
				resolvePromptSummary?.(json({ untrusted: 8, total: 8 }));
			});
			await tick(20);
			expect(review?.textContent).toContain("1 not trusted");
			expect(review?.textContent).not.toContain("8 not trusted");
		});

		test("a late summary failure cannot clear the count from the loaded prompt list", async () => {
			holdPromptSummary = true;
			await mount();
			const review = [...container.querySelectorAll("button")].find((button) =>
				button.textContent?.includes("Prompt review"),
			);
			if (review === undefined) throw new Error("prompt review settings entry was not rendered");
			await act(async () => {
				review.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			await tick(120);
			expect(review?.textContent).toContain("1 not trusted");
			await act(async () => {
				rejectPromptSummary?.(new Error("summary failed"));
			});
			await tick(20);
			expect(review?.textContent).toContain("1 not trusted");
		});

		test("a 409 demands a reload — no retry button", async () => {
			postScript.push(json({ error: "config changed" }, { status: 409 }));
			await mount();
			await editLogLevel();
			await tick(950);
			expect(posts).toHaveLength(1);
			expect(savebar()).toContain("reload the page");
			expect(retryButton()).toBeUndefined();
		});

		test("an engine the server's ttsDefaults lacks renders fallbacks instead of crashing", async () => {
			// Rollout skew: a freshly built client offers kinds an old
			// server's ttsDefaults does not answer for. Picking one must
			// degrade to the caption fallbacks — and even where a throw
			// slips through, the root ErrorBoundary (main.tsx) keeps the
			// app from blanking entirely.
			settingsResponse = {
				...SETTINGS_BODY,
				ttsDefaults: {
					openrouter: { model: "fish/s2", auth: "openrouter" },
					logfare: { model: "aura-2-en", auth: "logfare" },
					mimo: { model: "mimo-tts", auth: "mimo" },
				},
			};
			await mount();
			await act(async () => {
				[...container.querySelectorAll("button.idx")]
					.find((b) => b.textContent?.includes("Voice"))
					?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			const ttsOn = container.querySelector('button[aria-label="text to speech"]');
			expect(ttsOn).not.toBeNull();
			await act(async () => {
				ttsOn?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			const kind = container.querySelector<HTMLSelectElement>('select[aria-label="tts kind"]');
			expect(kind).not.toBeNull();
			await act(async () => {
				if (kind === null) return;
				kind.value = "onemin";
				kind.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			// The tree is alive and the unknown kind fell back to the
			// captions' copy — blank fields, honest captions, no crash.
			const kindNow = container.querySelector<HTMLSelectElement>('select[aria-label="tts kind"]');
			expect(kindNow).not.toBeNull();
			const rowByLabel = (text: string) =>
				[...container.querySelectorAll(".frow")].find(
					(r) => r.querySelector("label")?.textContent === text,
				);
			// Both default chains fell back — no server-provided default
			// exists for this kind: the model placeholder is blank with the
			// caption fallback, and the key row's KeyStatus carries the
			// empty name into its missing state instead of throwing.
			expect(rowByLabel("Model")?.querySelector("input")?.placeholder).toBe("");
			expect(container.textContent).toContain("Blank uses the kind's default.");
			const keyRow = [...(kindNow?.closest(".card")?.querySelectorAll(".row") ?? [])].find(
				(r) => r.querySelector(".rlabel")?.textContent === "Key",
			);
			expect(keyRow?.textContent).toContain("Key missing");
		});

		test("a skew tts kind picked on Voice survives opening Accounts (#281)", async () => {
			// The Accounts tab's key list bare-indexed
			// ttsDefaults[draft.tts.kind] — one tab over from the Voice
			// fix, so picking a skew kind on Voice and opening Accounts
			// threw mid-render and blanked the tree.
			settingsResponse = {
				...SETTINGS_BODY,
				ttsDefaults: {
					openrouter: { model: "fish/s2", auth: "openrouter" },
					logfare: { model: "aura-2-en", auth: "logfare" },
					mimo: { model: "mimo-tts", auth: "mimo" },
				},
			};
			await mount();
			await act(async () => {
				[...container.querySelectorAll("button.idx")]
					.find((b) => b.textContent?.includes("Voice"))
					?.dispatchEvent(
						new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
					);
			});
			const ttsOn = container.querySelector('button[aria-label="text to speech"]');
			expect(ttsOn).not.toBeNull();
			await act(async () => {
				ttsOn?.dispatchEvent(
					new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
				);
			});
			const kind = container.querySelector<HTMLSelectElement>('select[aria-label="tts kind"]');
			expect(kind).not.toBeNull();
			await act(async () => {
				if (kind === null) return;
				kind.value = "onemin";
				kind.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			// The crash site: Accounts reads the picked kind's default key.
			// With the skew fallback the tab renders — and the unknown kind
			// contributes no key row, so the empty-keys caption shows.
			await act(async () => {
				[...container.querySelectorAll("button.snav")]
					.find((b) => b.textContent?.includes("Accounts"))
					?.dispatchEvent(
						new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
					);
			});
			expect(container.textContent).toContain("Model services");
			expect(container.textContent).toContain(
				"Keys for search and voice services appear here once you use them.",
			);
		});

		test("a skew tr kind picked on Voice survives opening Accounts (#281)", async () => {
			// Same cross-tab skew as the ttsDefaults test above,
			// transcription side: the kind list still offers onemin, but an
			// old server's trDefaults answers nothing for it — Accounts'
			// key list reads the picked kind's default mid-render.
			settingsResponse = {
				...SETTINGS_BODY,
				transcriptionDefaults: trDefaultsNoOnemin,
			};
			await mount();
			await act(async () => {
				[...container.querySelectorAll("button.idx")]
					.find((b) => b.textContent?.includes("Voice"))
					?.dispatchEvent(
						new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
					);
			});
			const trOn = container.querySelector('button[aria-label="speech to text"]');
			expect(trOn).not.toBeNull();
			await act(async () => {
				trOn?.dispatchEvent(
					new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
				);
			});
			const kind = container.querySelector<HTMLSelectElement>(
				'select[aria-label="transcription kind"]',
			);
			expect(kind).not.toBeNull();
			await act(async () => {
				if (kind === null) return;
				kind.value = "onemin";
				kind.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			// The crash site: Accounts reads the picked kind's default key.
			// With the skew fallback the tab renders — and the unknown kind
			// contributes no key row, so the empty-keys caption shows.
			await act(async () => {
				[...container.querySelectorAll("button.snav")]
					.find((b) => b.textContent?.includes("Accounts"))
					?.dispatchEvent(
						new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
					);
			});
			expect(container.textContent).toContain("Model services");
			expect(container.textContent).toContain(
				"Keys for search and voice services appear here once you use them.",
			);
		});

		test("an engine the server's trDefaults lacks renders fallbacks instead of crashing", async () => {
			// Same skew class as the ttsDefaults test above, transcription
			// side: the kind list still offers onemin, but an old server's
			// defaults record answers nothing for it. Picking it must degrade
			// — there is no error boundary, so a thrown render blanks the
			// whole tree.
			settingsResponse = {
				...SETTINGS_BODY,
				transcriptionDefaults: trDefaultsNoOnemin,
			};
			await mount();
			await act(async () => {
				[...container.querySelectorAll("button.idx")]
					.find((b) => b.textContent?.includes("Voice"))
					?.dispatchEvent(
						new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
					);
			});
			const trOn = container.querySelector('button[aria-label="speech to text"]');
			expect(trOn).not.toBeNull();
			await act(async () => {
				trOn?.dispatchEvent(
					new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
				);
			});
			const kind = container.querySelector<HTMLSelectElement>('select[aria-label="transcription kind"]');
			expect(kind).not.toBeNull();
			await act(async () => {
				if (kind === null) return;
				kind.value = "onemin";
				kind.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			// The tree is alive: the engine took, the caption stays honest,
			// and the key row's KeyStatus carries the empty default name
			// into its missing state instead of throwing.
			const kindNow = container.querySelector<HTMLSelectElement>(
				'select[aria-label="transcription kind"]',
			);
			expect(kindNow).not.toBeNull();
			expect(kindNow?.value).toBe("onemin");
			expect(container.textContent).toContain("Blank uses the kind's default.");
			const keyRow = [...(kindNow?.closest(".card")?.querySelectorAll(".row") ?? [])].find(
				(r) => r.querySelector(".rlabel")?.textContent === "Key",
			);
			expect(keyRow?.textContent).toContain("Key missing");
		});

		test("a fallback entry whose kind the server's trDefaults lacks renders", async () => {
			// Config written before a downgrade can name a kind the (now
			// older) server's trDefaults lacks — the fallback card must
			// render with blank defaults, not throw.
			settingsResponse = {
				...SETTINGS_BODY,
				transcriptionDefaults: trDefaultsNoOnemin,
				config: {
					...SETTINGS_BODY.config,
					transcription: { kind: "whistle", fallbacks: [{ kind: "onemin" }] },
				},
			};
			await mount();
			await act(async () => {
				[...container.querySelectorAll("button.idx")]
					.find((b) => b.textContent?.includes("Voice"))
					?.dispatchEvent(
						new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
					);
			});
			const cards = [...container.querySelectorAll(".chain-card")];
			expect(cards).toHaveLength(1);
			const card = cards[0];
			// No server default exists for this kind: blank model
			// placeholder, and the key row's KeyStatus shows the missing
			// state instead of throwing on the absent default record.
			const model = card?.querySelector<HTMLInputElement>('input[aria-label="fallback 1 model"]');
			expect(model).not.toBeNull();
			expect(model?.placeholder).toBe("");
			expect(card?.textContent).toContain("Key missing");
		});

		test("a failed write isn't re-fired by the debounce on identical state", async () => {
			postScript.push(json({ error: "boom" }, { status: 500 }));
			await mount();
			await editLogLevel();
			await tick(950);
			expect(posts).toHaveLength(1);
			// Two more debounce windows — no chained retries.
			await tick(1800);
			expect(posts).toHaveLength(1);
			expect(savebar()).toBe("boom");
		});

		test("a refused save's message goes away once the edit is undone", async () => {
			postScript.push(json({ error: "operators may not be empty" }, { status: 422 }));
			await mount();
			await editLogLevel();
			await tick(950);
			expect(savebar()).toBe("operators may not be empty");
			const info = [...container.querySelectorAll('[aria-label="Log level"] button')].find(
				(b) => b.textContent === "info",
			)!;
			await act(async () => {
				info.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
			});
			expect(savebar()).toBe("");
			expect(posts).toHaveLength(1);
		});
	});
});
