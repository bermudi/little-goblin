import { afterEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AppAttentionItem, AppBrowserSigninResponse } from "../../../src/http/app-wire.ts";
import { LiveStore } from "../live.ts";
import { LiveProvider } from "../useLive.tsx";
import { BrowserSigninCard } from "./BrowserSigninCard.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let oldFetch: typeof fetch | undefined;
let installed: [string, PropertyDescriptor | undefined][] = [];

interface Call {
	method: string;
	url: string;
	body: string;
}

function signinItem(detail = "Waiting for a private sign-in choice"): AppAttentionItem {
	return {
		id: "browser-signin:app/agent-01",
		kind: "browser-signin",
		title: "Browser sign-in",
		detail,
		createdAt: null,
		conversationId: "app/chat-1017",
		childConversationId: "app/agent-01",
		desktop: "shop",
		target: { kind: "conversation", conversationId: "app/chat-1017" },
	};
}

function card(over: Partial<AppBrowserSigninResponse> = {}): AppBrowserSigninResponse {
	return {
		id: "request-a",
		state: "open",
		stage: "password",
		pageOrigin: "https://a.test",
		actionOrigin: "https://a.test",
		candidates: [],
		reason: null,
		saved: null,
		...over,
	};
}

function update(state: AppBrowserSigninResponse["state"], version: string) {
	return {
		parentConversationId: "app/chat-1017",
		desktop: "shop",
		childConversationId: "app/agent-01",
		state,
		version,
	};
}

function serve(
	handler: (call: Call) => Response,
	attention: unknown[] = [signinItem()],
	updates: unknown[] = [],
): Call[] {
	const calls: Call[] = [];
	oldFetch ??= globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const call = { method: init?.method ?? "GET", url: String(input), body: String(init?.body ?? "") };
		calls.push(call);
		if (call.url.startsWith("/api/app/attention")) return Response.json({ items: attention, unavailable: [] });
		if (call.url === "/api/app/browser-signins") return Response.json({ updates });
		return handler(call);
	}) as unknown as typeof fetch;
	return calls;
}

async function mount(node: ReactNode, store = new LiveStore(null)) {
	win = new Window({ url: "http://goblin.test/app/" });
	win.document.body.innerHTML = '<div id="root"></div>';
	container = win.document.querySelector("#root") as unknown as HTMLElement;
	installed = [];
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["HTMLElement", win.HTMLElement],
		["HTMLInputElement", win.HTMLInputElement],
		["HTMLButtonElement", win.HTMLButtonElement],
		["HTMLSelectElement", win.HTMLSelectElement],
		["HTMLTextAreaElement", win.HTMLTextAreaElement],
		["HTMLFieldSetElement", win.HTMLFieldSetElement],
		["HTMLFormElement", win.HTMLFormElement],
		["Event", win.Event],
		["MouseEvent", win.MouseEvent],
		["KeyboardEvent", win.KeyboardEvent],
		["CustomEvent", win.CustomEvent],
		["requestAnimationFrame", win.requestAnimationFrame.bind(win)],
		["cancelAnimationFrame", win.cancelAnimationFrame.bind(win)],
	] as const) {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	}
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(container);
	await act(async () => root?.render(<LiveProvider store={store}>{node}</LiveProvider>));
	return store;
}

async function settle(until: () => boolean) {
	for (let i = 0; i < 50 && !until(); i++) {
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	}
}

function renderSignin() {
	return <BrowserSigninCard token={null} parentConversationId="app/chat-1017" childConversationId="app/agent-01" />;
}

async function typeInto(selector: string, value: string) {
	await act(async () => {
		const field = container.querySelector<HTMLInputElement>(selector)!;
		field.focus();
		Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(field, value);
		field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		field.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "s" }) as unknown as Event);
	});
}

afterEach(async () => {
	if (root !== null) await act(async () => root?.unmount());
	root = null;
	if (win !== undefined) await win.happyDOM.close();
	if (oldFetch !== undefined) globalThis.fetch = oldFetch;
	oldFetch = undefined;
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	for (const [name, descriptor] of installed) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
	installed = [];
});

test("a saved manual login shows the submission and save result", async () => {
	serve(() => Response.json(card({ state: "submitted", saved: "saved" })));
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	const text = container.querySelector(".browser-signin-card")?.textContent;
	expect(text).toContain("Submitted. Goblin checks the page to see if the sign-in worked.");
	expect(text).toContain("Saved to Proton Pass.");
});

test("a failed Pass save is shown on the card", async () => {
	serve(() => Response.json(card({ state: "submitted", saved: "failed" })));
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	const text = container.querySelector(".browser-signin-card")?.textContent;
	expect(text).toContain("Submitted. Goblin checks the page to see if the sign-in worked.");
	expect(text).toContain("Saving to Proton Pass failed.");
});

test("the manual sign-in fields use the app's field styles", async () => {
	serve(() => Response.json(card()));
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-form") !== null);
	const inputs = [...container.querySelectorAll(".browser-signin-form input[name], .browser-signin-form input[type='password']")];
	expect(inputs.length).toBe(2);
	for (const input of inputs) {
		expect(input.classList.contains("ui-input")).toBe(true);
		expect(input.closest(".ui-field")?.querySelector(".ui-field-label")?.textContent).not.toBeUndefined();
	}
});

test("the private form resets when the card request changes", async () => {
	let current = card({ id: "request-a", pageOrigin: "https://a.test" });
	const calls = serve(() => Response.json(current));
	const store = await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-form") !== null);
	const checkbox = () => container.querySelector<HTMLButtonElement>(".browser-signin-save [role='checkbox']");
	const username = () => container.querySelector<HTMLInputElement>('.browser-signin-form input[name="username"]');
	const password = () => container.querySelector<HTMLInputElement>('.browser-signin-form input[type="password"]');
	expect(checkbox()?.getAttribute("aria-checked")).toBe("false");
	await typeInto('.browser-signin-form input[name="username"]', "leftover-user");
	await typeInto('.browser-signin-form input[type="password"]', "leftover-password");
	await act(async () => checkbox()!.click());
	expect(username()?.value).toBe("leftover-user");
	expect(password()?.value).toBe("leftover-password");
	expect(checkbox()?.getAttribute("aria-checked")).toBe("true");
	current = card({ id: "request-b", pageOrigin: "https://b.test" });
	await act(async () => {
		store.update("browser-signins", () => ({ updates: [update("open", "request-b")] }));
	});
	await settle(() => container.textContent?.includes("https://b.test") === true);
	expect(calls.filter((call) => call.url.startsWith("/api/app/browser-signins/")).length).toBeGreaterThanOrEqual(2);
	expect(username()?.value).toBe("");
	expect(password()?.value).toBe("");
	expect(checkbox()?.getAttribute("aria-checked")).toBe("false");
});

test("the private form resets after a submit", async () => {
	const calls = serve((call) => Response.json(
		call.method === "POST" ? card({ state: "submitted" }) : card(),
	));
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-form") !== null);
	const checkbox = () => container.querySelector<HTMLButtonElement>(".browser-signin-save [role='checkbox']");
	await typeInto('.browser-signin-form input[name="username"]', "leftover-user");
	await typeInto('.browser-signin-form input[type="password"]', "leftover-password");
	await act(async () => checkbox()!.click());
	expect(checkbox()?.getAttribute("aria-checked")).toBe("true");
	const form = container.querySelector(".browser-signin-form")!;
	await act(async () => {
		form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
	});
	await settle(() => calls.some((call) => call.method === "POST"));
	await settle(() => container.textContent?.includes("Submitted. Goblin checks the page") === true);
	expect(container.querySelector<HTMLInputElement>('.browser-signin-form input[name="username"]')?.value ?? "").toBe("");
	expect(container.querySelector<HTMLInputElement>('.browser-signin-form input[type="password"]')?.value ?? "").toBe("");
	expect(container.querySelector<HTMLButtonElement>(".browser-signin-save [role='checkbox']")?.getAttribute("aria-checked") ?? null).toBeNull();
});

test("a request that goes terminal before the card's first fetch shows its saved result", async () => {
	let terminal = false;
	const calls = serve((call) => {
		if (call.url.startsWith("/api/app/browser-signins/")) {
			return terminal
				? Response.json(card({ state: "submitted", saved: "saved" }))
				: Response.json({ error: "Sign-in request not found." }, { status: 404 });
		}
		return Response.json({});
	}, []);
	const store = await mount(renderSignin());
	await settle(() => calls.some((call) => call.url.startsWith("/api/app/browser-signins/")));
	await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
	expect(container.querySelector(".browser-signin-card")).toBeNull();
	terminal = true;
	await act(async () => {
		store.update("browser-signins", () => ({ updates: [update("submitted", "v1")] }));
	});
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	const text = container.querySelector(".browser-signin-card")?.textContent;
	expect(text).toContain("Submitted. Goblin checks the page to see if the sign-in worked.");
	expect(text).toContain("Saved to Proton Pass.");
});

test("a handover before the card's first fetch shows its reason", async () => {
	let terminal = false;
	const calls = serve((call) => {
		if (call.url.startsWith("/api/app/browser-signins/")) {
			return terminal
				? Response.json(card({ state: "handover", reason: "saved logins could not be listed" }))
				: Response.json({ error: "Sign-in request not found." }, { status: 404 });
		}
		return Response.json({});
	}, []);
	const store = await mount(renderSignin());
	await settle(() => calls.some((call) => call.url.startsWith("/api/app/browser-signins/")));
	await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
	expect(container.querySelector(".browser-signin-card")).toBeNull();
	terminal = true;
	await act(async () => {
		store.update("browser-signins", () => ({ updates: [update("handover", "v1")] }));
	});
	await settle(() => container.querySelector(".browser-signin-card") !== null);
	expect(container.querySelector(".browser-signin-card")?.textContent).toContain("Sign-in stopped: saved logins could not be listed.");
});

test("a non-404 failure on the first fetch shows the load error", async () => {
	serve(() => Response.json({ error: "desktop browser unavailable" }, { status: 500 }));
	await mount(renderSignin());
	await settle(() => container.querySelector('[role="alert"]') !== null);
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load the private sign-in card.");
});

test("a later successful load clears the first-load error", async () => {
	let failing = true;
	serve((call) => {
		if (call.url.startsWith("/api/app/browser-signins/")) {
			return failing
				? Response.json({ error: "desktop browser unavailable" }, { status: 500 })
				: Response.json(card());
		}
		return Response.json({});
	}, []);
	const store = await mount(renderSignin());
	await settle(() => container.querySelector('[role="alert"]') !== null);
	failing = false;
	await act(async () => {
		store.update("browser-signins", () => ({ updates: [update("open", "v1")] }));
	});
	await settle(() => container.querySelector(".browser-signin-card button") !== null);
	expect(container.querySelector('[role="alert"]')).toBeNull();
});

test("a 404 on the first fetch renders neither the card nor an error", async () => {
	const calls = serve(() => Response.json({ error: "Sign-in request not found." }, { status: 404 }));
	await mount(renderSignin());
	await settle(() => calls.some((call) => call.url.startsWith("/api/app/browser-signins/")));
	await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
	expect(container.querySelector(".browser-signin-card")).toBeNull();
	expect(container.querySelector('[role="alert"]')).toBeNull();
	expect(container.textContent).toBe("");
});

test("the save checkbox shows its box and toggles on a direct click", async () => {
	serve(() => Response.json(card()));
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-form") !== null);
	const checkbox = container.querySelector<HTMLButtonElement>(".browser-signin-save [role='checkbox']")!;
	expect(checkbox.classList.contains("note-select")).toBe(true);
	expect(checkbox.getAttribute("aria-checked")).toBe("false");
	await act(async () => checkbox.click());
	expect(checkbox.getAttribute("aria-checked")).toBe("true");
	await act(async () => checkbox.click());
	expect(checkbox.getAttribute("aria-checked")).toBe("false");
});

for (const [name, next] of [
	["the server says it was submitted", card({ state: "submitted" })],
	["a new sign-in request arrives", card({ id: "request-b", pageOrigin: "https://b.test" })],
] as const) {
	test(`the unconfirmed sign-in warning goes away once ${name}`, async () => {
		let current = card();
		serve((call) => call.method === "POST"
			? Response.json({ error: "gateway timeout" }, { status: 504 })
			: Response.json(current));
		const store = await mount(renderSignin());
		await settle(() => container.querySelector(".browser-signin-form") !== null);
		await act(async () => container.querySelector<HTMLButtonElement>(".ask-dismiss")!.click());
		await settle(() => container.querySelector('[role="alert"]') !== null);
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't confirm the sign-in result.");
		current = next;
		await act(async () => {
			store.update("browser-signins", () => ({ updates: [update(next.state, "v2")] }));
		});
		await settle(() => container.querySelector('[role="alert"]') === null);
		expect(container.querySelector('[role="alert"]')).toBeNull();
	});
}

const saved = { id: "login-1", title: "Shop login", username: "me", hasTotp: false };
const withCode = { id: "login-2", title: "Bank login", username: "", hasTotp: true };

test("a one-time code step offers only logins that hold a code, and no password form", async () => {
	serve(() => Response.json(card({ stage: "totp", candidates: [saved, withCode] })));
	await mount(renderSignin());
	await settle(() => container.textContent?.includes("Bank login") === true);
	expect(container.textContent).toContain("Use code for Bank login");
	expect(container.textContent).not.toContain("Shop login");
	expect(container.querySelector(".browser-signin-form")).toBeNull();
});

test("typed credentials leave the card when a saved login is chosen", async () => {
	const answer = Promise.withResolvers<Response>();
	const calls = serve(
		(call) => call.method === "POST" ? answer.promise as unknown as Response : Response.json(card({ candidates: [saved] })),
	);
	await mount(renderSignin());
	await settle(() => container.querySelector(".browser-signin-form") !== null);
	await typeInto('.browser-signin-form input[name="username"]', "typed-user");
	await typeInto('.browser-signin-form input[type="password"]', "typed-password");
	const choose = [...container.querySelectorAll("button")].find((button) => button.textContent === "Shop login · me");
	await act(async () => choose?.click());
	expect(container.textContent).toContain("Signing in");
	expect(calls.filter((call) => call.method === "POST").map((call) => JSON.parse(call.body))).toEqual([
		{ action: "choose", candidateId: "login-1" },
	]);
	await act(async () => answer.resolve(Response.json(card({ candidates: [saved] }))));
	await settle(() => container.querySelector(".browser-signin-form") !== null);
	expect(container.querySelector<HTMLInputElement>('.browser-signin-form input[name="username"]')?.value).toBe("");
	expect(container.querySelector<HTMLInputElement>('.browser-signin-form input[type="password"]')?.value).toBe("");
});

test("an uncertain sign-in says not to retry and offers nothing to tap", async () => {
	serve(() => Response.json(card({ state: "uncertain", candidates: [saved] })));
	await mount(renderSignin());
	await settle(() => container.textContent?.includes("Do not retry") === true);
	expect(container.textContent).toContain("The sign-in result is uncertain. Do not retry.");
	expect(container.querySelector("button, form")).toBeNull();
});
