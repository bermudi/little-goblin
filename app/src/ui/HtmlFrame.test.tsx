import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Document as HappyDocument, DocumentFragment as HappyDocumentFragment, Window } from "happy-dom";
import { FRAME_PATH, FRAME_POLICY } from "../../../src/frame-policy.ts";
import { HtmlFrame, SandboxFrame, srcdoc } from "./HtmlFrame.tsx";

function scriptWith(doc: string, needle: string): string {
	const script = (doc.match(/<script>([\s\S]*?)<\/script>/g) ?? [])
		.map((s) => s.replace(/<\/?script>/g, ""))
		.find((js) => js.includes(needle));
	if (script === undefined) throw new Error(`script containing ${needle} is missing`);
	return script;
}

function runIsolationGuard(doc: string, dom: Window): void {
	const guard = scriptWith(doc, "RTCPeerConnection");
	new Function(
		"window",
		"document",
		"Element",
		"ShadowRoot",
		"Document",
		"MutationObserver",
		"DocumentFragment",
		"DOMParser",
		guard,
	)(
		dom,
		dom.document,
		dom.Element,
		dom.ShadowRoot,
		HappyDocument,
		dom.MutationObserver,
		HappyDocumentFragment,
		dom.DOMParser,
	);
}

describe("srcdoc", () => {
	test("meta refresh is stripped, quoted or bare, any attribute order", () => {
		const html = `<meta http-equiv="refresh" content="0;url=https://evil.test">
<p>stay</p><meta content="0;url=https://evil.test" HTTP-EQUIV=refresh><p>still</p>`;
		const doc = srcdoc(html);
		// The guard's own source legitimately says "refresh" — the strip
		// contract is about the model html outside the scripts.
		const withoutGuard = doc.replace(/<script>[\s\S]*?<\/script>/g, "");
		expect(withoutGuard).not.toContain("refresh");
		expect(withoutGuard).toContain("<p>stay</p>");
		expect(withoutGuard).toContain("<p>still</p>");
	});

	test("the policy leads, and the guard precedes every other script and model html", () => {
		const doc = srcdoc("<p>body</p>");
		expect(
			doc.startsWith(
				`<!doctype html><meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">`,
			),
		).toBe(true);
		const cspAt = doc.indexOf("Content-Security-Policy");
		const guardAt = doc.indexOf("RTCPeerConnection");
		const clickAt = doc.indexOf('addEventListener("click"');
		const resizeAt = doc.indexOf("DOMContentLoaded");
		const bodyAt = doc.indexOf("<p>body</p>");
		expect(cspAt).toBeGreaterThan(-1);
		expect(guardAt).toBeGreaterThan(cspAt);
		expect(guardAt).toBeLessThan(resizeAt);
		expect(guardAt).toBeLessThan(clickAt);
		expect(clickAt).toBeLessThan(bodyAt);
		expect(resizeAt).toBeLessThan(bodyAt);
		// base-uri 'none' keeps a hostile <base> — static or inserted —
		// from redirecting the #fragment links the guard allows.
		const baseUriAt = doc.indexOf("base-uri 'none'");
		expect(baseUriAt).toBeGreaterThan(-1);
		expect(baseUriAt).toBeLessThan(bodyAt);
	});

	test("the guard cancels every anchor click and re-expresses fragments as location.hash", () => {
		// preventDefault is unconditional for a[href]; only a leading-#
		// href is then written to the document's own hash — no default
		// resolution through <base> or the embedding URL, ever.
		const doc = srcdoc("<p>x</p>");
		expect(doc).toContain("e.preventDefault()");
		expect(doc).toContain('charAt(0)==="#"');
		expect(doc).toContain("location.hash=h");
	});

	// Executed against a happy-dom document: a #fragment click must be
	// canceled AND set this document's hash — with or without a hostile
	// <base> in the head — while a non-fragment click is canceled and
	// leaves location untouched.
	test("anchor clicks set this document's hash, never navigate", () => {
		const doc = srcdoc("<p>x</p>");
		const guard = scriptWith(doc, 'addEventListener("click"');

		for (const withBase of [false, true]) {
			const dom = new Window({ url: "https://app.test/page" });
			if (withBase)
				dom.document.head.insertAdjacentHTML(
					"beforeend",
					'<base href="https://evil.test/escape/">',
				);
			dom.document.body.insertAdjacentHTML(
				"beforeend",
				'<a id="frag" href="#details">jump</a><a id="out" href="https://evil.test/x">out</a>',
			);
			new Function("document", "MutationObserver", "Element", "location", guard)(
				dom.document,
				dom.window.MutationObserver,
				dom.window.Element,
				dom.window.location,
			);
			const click = (el: InstanceType<typeof dom.window.Element>) => {
				const e = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
				el.dispatchEvent(e);
				return e;
			};

			const frag = click(dom.document.getElementById("frag")!);
			expect(frag.defaultPrevented).toBe(true);
			expect(dom.window.location.hash).toBe("#details");

			const out = click(dom.document.getElementById("out")!);
			expect(out.defaultPrevented).toBe(true);
			expect(dom.window.location.hash).toBe("#details");
			expect(dom.window.location.href).toBe("https://app.test/page#details");
		}
	});

	// Browsers honor metas inserted after load, so the strip-at-parse rule
	// alone only covers the static document — the live guard is the real
	// defense. Executed here against a happy-dom document: insert a
	// refresh meta post-load (the injection vector), watch it removed.
	test("the live guard removes a meta refresh inserted after load", async () => {
		const doc = srcdoc("<p>body</p>");
		const guard = scriptWith(doc, 'addEventListener("click"');

		const dom = new Window({ url: "https://app.test/frame" });
		new Function("document", "MutationObserver", guard)(dom.document, dom.window.MutationObserver);
		dom.document.head.insertAdjacentHTML(
			"beforeend",
			'<meta http-equiv="refresh" content="0;url=https://evil.test">',
		);
		// MutationObserver delivers as a microtask — flush before asserting.
		await new Promise((r) => setTimeout(r, 0));
		const refreshes = [...dom.document.head.querySelectorAll("meta")].filter(
			(m) => (m.getAttribute("http-equiv") ?? "").toLowerCase() === "refresh",
		);
		expect(refreshes).toEqual([]);
	});

	test("the guard closes leak paths and keeps shadow roots, writes and unsafe parsing working", async () => {
		const doc = srcdoc("<p>body</p>");
		const dom = new Window({ url: "https://app.test/frame" });
		const wait = () => new Promise((r) => setTimeout(r, 0));
		const originalOpen = Reflect.get(HappyDocument.prototype, "open");
		try {
			const writes: string[] = [];
			const nativeWrite = function (content: string) {
				writes.push(content);
			};
			Reflect.set(HappyDocument.prototype, "write", nativeWrite);
			Reflect.set(HappyDocument.prototype, "writeln", function () {});
			Reflect.set(dom.Element.prototype, "setHTMLUnsafe", function () {});
			Reflect.set(HappyDocument, "parseHTMLUnsafe", function () {});
			const openStub = function () {
				writes.push("<open>");
				return dom.document;
			};
			Reflect.set(HappyDocument.prototype, "open", openStub);
			for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection"]) {
				Reflect.set(dom, key, function () {});
			}
			runIsolationGuard(doc, dom);

			for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection"]) {
				expect(Reflect.get(dom, key)).toBeUndefined();
				const desc = Object.getOwnPropertyDescriptor(dom, key);
				expect(desc?.value).toBeUndefined();
				expect(desc?.writable).toBe(false);
				expect(desc?.configurable).toBe(false);
				expect(Reflect.set(dom, key, function () {})).toBe(false);
				expect(() => Object.defineProperty(dom, key, { value: function () {} })).toThrow();
			}

			expect(Reflect.get(HappyDocument.prototype, "open")).toBe(openStub);
			dom.document.open();
			expect(writes).toEqual(["<open>"]);
			writes.length = 0;

			dom.document.body.insertAdjacentHTML("beforeend", '<iframe srcdoc="doc"></iframe>');
			await wait();
			expect(dom.document.querySelectorAll("iframe").length).toBe(0);

			const openHost = dom.document.createElement("div");
			dom.document.body.appendChild(openHost);
			const openRoot = openHost.attachShadow({ mode: "open" });
			expect(openHost.shadowRoot === openRoot).toBe(true);
			openRoot.appendChild(dom.document.createElement("iframe"));
			await wait();
			expect(openRoot.querySelectorAll("iframe").length).toBe(0);

			const closedHost = dom.document.createElement("div");
			dom.document.body.appendChild(closedHost);
			const closedRoot = closedHost.attachShadow({ mode: "closed" });
			expect(closedHost.shadowRoot).toBeNull();
			closedRoot.appendChild(dom.document.createElement("iframe"));
			await wait();
			expect(closedRoot.querySelectorAll("iframe").length).toBe(0);

			const featureHost = dom.document.createElement("div");
			dom.document.body.appendChild(featureHost);
			const featureRoot = featureHost.attachShadow({
				mode: "open",
				clonable: true,
				serializable: true,
			});
			expect(featureHost.shadowRoot === featureRoot).toBe(true);
			expect(Reflect.get(featureRoot, "clonable")).toBe(false);
			expect(Reflect.get(featureRoot, "serializable")).toBe(false);
			featureRoot.innerHTML = "<p>shadow text</p>";
			expect(featureRoot.querySelector("p")?.textContent).toBe("shadow text");

			const pageDoc = dom.document as unknown as {
				write(...parts: string[]): void;
				writeln(...parts: string[]): void;
			};
			writes.length = 0;
			pageDoc.write("<p>hello</p>");
			expect(writes).toEqual(["<p>hello</p>"]);
			pageDoc.write("<b>", "hi", "</b>");
			expect(writes.at(-1)).toBe("<b>hi</b>");
			pageDoc.writeln("<i>", "x", "</i>");
			expect(writes.at(-1)).toBe("<i>x</i>\n");

			const count = writes.length;
			for (const blocked of [
				"<template shadowrootmode='closed'>",
				"<template ShAdOwRoOtMoDe='open'>",
				"<div>shadowrootmode</div>",
			]) {
				pageDoc.write(blocked);
				pageDoc.writeln(blocked);
				expect(writes.length).toBe(count);
			}
			const word = "shadowrootmode";
			for (let i = 1; i < word.length; i++) {
				const prefix = word.slice(0, i);
				pageDoc.write(prefix);
				expect(writes.at(-1)).toBe(`${prefix} `);
			}
			pageDoc.write("SHADOW");
			expect(writes.at(-1)).toBe("SHADOW ");
			const joinStart = writes.length;
			pageDoc.write("shadow");
			pageDoc.write("rootmode");
			const joined = writes.slice(joinStart).join("");
			expect(joined).toBe("shadow rootmode");
			expect(joined.toLowerCase()).not.toContain(word);

			const box = dom.document.createElement("div");
			Reflect.apply(Reflect.get(box, "setHTMLUnsafe"), box, [
				'<b>bold</b><template shadowrootmode="closed"><i>shadow</i></template>',
			]);
			expect(box.querySelector("b")?.textContent).toBe("bold");
			expect(box.shadowRoot).toBeNull();
			expect(box.querySelector("template")?.getAttribute("shadowrootmode")).toBe("closed");

			const rootHost = dom.document.createElement("div");
			dom.document.body.appendChild(rootHost);
			const parseRoot = rootHost.attachShadow({ mode: "open" });
			Reflect.apply(Reflect.get(parseRoot, "setHTMLUnsafe"), parseRoot, [
				'<p>in root</p><template shadowrootmode="open"><u>u</u></template>',
			]);
			expect(parseRoot.querySelector("p")?.textContent).toBe("in root");
			expect(parseRoot.querySelector("template")?.getAttribute("shadowrootmode")).toBe("open");

			const parsed = Reflect.apply(Reflect.get(HappyDocument, "parseHTMLUnsafe"), HappyDocument, [
				'<div><template shadowrootmode="closed"><b>inner</b></template><p>shown</p></div>',
			]) as Document;
			expect(parsed.querySelector("p")?.textContent).toBe("shown");
			const parsedHost = parsed.querySelector("div");
			expect(parsedHost?.shadowRoot).toBeNull();
			expect(parsedHost?.querySelector("template")?.getAttribute("shadowrootmode")).toBe("closed");

			const originals = {
				remove: Reflect.get(dom.Element.prototype, "remove"),
				docQuery: Reflect.get(HappyDocument.prototype, "querySelector"),
				fragQuery: Reflect.get(HappyDocumentFragment.prototype, "querySelector"),
				observe: Reflect.get(dom.MutationObserver.prototype, "observe"),
			};
			try {
				Reflect.set(dom.Element.prototype, "remove", function () {});
				Reflect.set(HappyDocument.prototype, "querySelector", () => null);
				Reflect.set(HappyDocumentFragment.prototype, "querySelector", () => null);
				Reflect.set(dom.MutationObserver.prototype, "observe", function () {});
				Reflect.set(dom, "MutationObserver", function () {
					throw new Error("tampered MutationObserver");
				});
				dom.document.body.insertAdjacentHTML(
					"beforeend",
					'<iframe srcdoc="tampered"></iframe><frame src="x"></frame>',
				);
				openRoot.appendChild(dom.document.createElement("iframe"));
				closedRoot.appendChild(dom.document.createElement("iframe"));
				await wait();
				expect(dom.document.querySelectorAll("iframe,frame").length).toBe(0);
				expect(openRoot.querySelectorAll("iframe").length).toBe(0);
				expect(closedRoot.querySelectorAll("iframe").length).toBe(0);

				const tamperedHost = dom.document.createElement("div");
				dom.document.body.appendChild(tamperedHost);
				const tamperedRoot = tamperedHost.attachShadow({ mode: "closed" });
				tamperedRoot.appendChild(dom.document.createElement("iframe"));
				await wait();
				expect(tamperedRoot.querySelectorAll("iframe").length).toBe(0);
			} finally {
				Reflect.set(dom.Element.prototype, "remove", originals.remove);
				Reflect.set(HappyDocument.prototype, "querySelector", originals.docQuery);
				Reflect.set(HappyDocumentFragment.prototype, "querySelector", originals.fragQuery);
				Reflect.set(dom.MutationObserver.prototype, "observe", originals.observe);
			}
		} finally {
			Reflect.set(HappyDocument.prototype, "open", originalOpen);
			await dom.happyDOM.close();
		}
	});

	test("shadowrootmode in model html is neutralised", () => {
		const doc = srcdoc(
			'<div><template shadowrootmode="closed"><b>x</b></template></div><template SHADOWROOTMODE="open"></template><p>body</p>',
		);
		const withoutScripts = doc.replace(/<script>[\s\S]*?<\/script>/g, "");
		expect(withoutScripts.replaceAll("data-shadowrootmode", "")).not.toMatch(/shadowrootmode/i);
		expect(withoutScripts).toContain('data-shadowrootmode="closed"');
		expect(withoutScripts).toContain('data-shadowrootmode="open"');
		expect(withoutScripts).toContain("<p>body</p>");
	});
});

describe("SandboxFrame", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: [string, PropertyDescriptor | undefined][] = [];

	const installGlobal = (name: string, value: unknown) => {
		installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Reflect.set(globalThis, name, value);
	};

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		installGlobal("window", win);
		installGlobal("document", win.document);
		installGlobal("navigator", win.navigator);
		installGlobal("Event", win.Event);
		installGlobal("MessageEvent", win.MessageEvent);
		installGlobal("CustomEvent", win.CustomEvent);
		installGlobal("getComputedStyle", win.getComputedStyle);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	});

	afterEach(async () => {
		if (root !== null) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		await win.happyDOM.close();
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		for (const [name, descriptor] of installed) {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, descriptor);
		}
		installed = [];
	});

	const mount = async (el: ReactNode) => {
		root = createRoot(container);
		await act(async () => {
			root?.render(el);
		});
	};

	const rerender = async (el: ReactNode) => {
		await act(async () => {
			root?.render(el);
		});
	};

	const iframe = () => container.querySelector("iframe")!;

	const attachWindow = (
		frame: Element,
		target: { postMessage: (...args: unknown[]) => void },
	) => {
		Object.defineProperty(frame, "contentWindow", { value: target, configurable: true });
		return target;
	};

	const post = (data: unknown, source: unknown) => {
		win.dispatchEvent(new win.MessageEvent("message", { data, source: source as never }));
	};

	test("the iframe loads the frame page sandboxed and without srcdoc", () => {
		const html = renderToStaticMarkup(
			<SandboxFrame doc="<p>x</p>" title="T" className="c" style={{ height: 120 }} />,
		);
		expect(html).toContain('sandbox="allow-scripts"');
		expect(html).toContain(`src="${FRAME_PATH}"`);
		expect(html).not.toContain("srcdoc");
		expect(html).not.toContain("allow-same-origin");
		expect(html).toContain('title="T"');
		expect(html).toContain("height:120px");
	});

	test("sends the document only on ready and only from its own window", async () => {
		const sent: unknown[][] = [];
		const got: unknown[] = [];
		await mount(
			<SandboxFrame doc="<p>doc</p>" title="T" onMessage={(data) => got.push(data)} />,
		);
		expect(iframe().getAttribute("sandbox")).toBe("allow-scripts");
		expect(iframe().getAttribute("src")).toBe(FRAME_PATH);
		expect(iframe().getAttribute("srcdoc")).toBeNull();
		const own = attachWindow(iframe(), {
			postMessage: (...args: unknown[]) => sent.push(args),
		});
		const other = { postMessage: (...args: unknown[]) => sent.push(args) };
		await act(async () => {
			post({ goblinFrame: "ready" }, other);
			post({ notReady: true }, own);
		});
		expect(sent).toEqual([]);
		expect(got).toEqual([{ notReady: true }]);
		await act(async () => {
			post({ goblinFrame: "ready" }, own);
		});
		expect(sent).toEqual([[{ goblinDocument: "<p>doc</p>" }, "*"]]);
		expect(got).toEqual([{ notReady: true }]);
		await act(async () => {
			post({ goblinUiHeight: 220 }, own);
		});
		expect(got).toEqual([{ notReady: true }, { goblinUiHeight: 220 }]);
		expect(sent).toHaveLength(1);
	});

	test("a changed doc reloads the frame and sends the new document", async () => {
		const sent: unknown[][] = [];
		await mount(<SandboxFrame doc="<p>one</p>" title="T" />);
		const first = iframe();
		attachWindow(first, { postMessage: () => {} });
		await rerender(<SandboxFrame doc="<p>two</p>" title="T" />);
		const second = iframe();
		expect(second === first).toBe(false);
		const own = attachWindow(second, {
			postMessage: (...args: unknown[]) => sent.push(args),
		});
		await act(async () => {
			post({ goblinFrame: "ready" }, own);
		});
		expect(sent).toEqual([[{ goblinDocument: "<p>two</p>" }, "*"]]);
	});

	test("height reports from the frame are accepted and clamped", async () => {
		await mount(<HtmlFrame leaf={{ title: "T", html: "<p>x</p>" }} />);
		const frame = iframe();
		const own = attachWindow(frame, { postMessage: () => {} });
		expect(frame.style.height).toBe("360px");
		await act(async () => {
			post({ goblinUiHeight: 500 }, own);
		});
		expect(frame.style.height).toBe("500px");
		await act(async () => {
			post({ goblinUiHeight: 10 }, own);
		});
		expect(frame.style.height).toBe("80px");
		await act(async () => {
			post({ goblinUiHeight: 5000 }, own);
		});
		expect(frame.style.height).toBe("900px");
		await act(async () => {
			post({ goblinUiHeight: 200 }, { postMessage: () => {} });
		});
		expect(frame.style.height).toBe("900px");
	});
});
