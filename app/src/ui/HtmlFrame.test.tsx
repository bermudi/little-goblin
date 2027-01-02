import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
	Document as HappyDocument,
	DocumentFragment as HappyDocumentFragment,
	PropertySymbol,
	Window,
} from "happy-dom";
import { FRAME_PATH, FRAME_POLICY } from "../../../src/frame-policy.ts";
import { HtmlFrame, SandboxFrame, srcdoc } from "./HtmlFrame.tsx";

function expectSafeTags(output: string): void {
	expect(output.toLowerCase()).not.toContain("<link");
	expect(output.replace(/<template shadowrootmode=x/gi, "").toLowerCase()).not.toContain(
		"<template",
	);
}

function scriptBody(html: string): string {
	const match = /<script[^>]*>([\s\S]*?)<\/script>/i.exec(html);
	return match?.[1] ?? "";
}

function scriptWith(doc: string, needle: string): string {
	const script = (doc.match(/<script>([\s\S]*?)<\/script>/g) ?? [])
		.map((s) => s.replace(/<\/?script>/g, ""))
		.find((js) => js.includes(needle));
	if (script === undefined) throw new Error(`script containing ${needle} is missing`);
	return script;
}

function runIsolationGuard(doc: string, dom: Window): void {
	const guard = scriptWith(doc, "RTCPeerConnection");
	const implementation = Reflect.get(dom.document, "implementation") as { constructor: unknown };
	new Function(
		"window",
		"document",
		"Element",
		"HTMLElement",
		"HTMLTemplateElement",
		"ShadowRoot",
		"Document",
		"MutationObserver",
		"DocumentFragment",
		"CharacterData",
		"Node",
		"DOMParser",
		"Range",
		"DOMImplementation",
		"CustomElementRegistry",
		guard,
	)(
		dom,
		dom.document,
		dom.Element,
		Reflect.get(dom, "HTMLElement"),
		Reflect.get(dom, "HTMLTemplateElement"),
		dom.ShadowRoot,
		HappyDocument,
		dom.MutationObserver,
		HappyDocumentFragment,
		Reflect.get(dom, "CharacterData"),
		Reflect.get(dom, "Node"),
		dom.DOMParser,
		Reflect.get(dom, "Range"),
		implementation.constructor,
		Reflect.get(dom, "CustomElementRegistry"),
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
		const originalClose = Reflect.get(HappyDocument.prototype, "close");
		let recordWrites = true;
		try {
			const writes: string[] = [];
			const originalWrite = Reflect.get(HappyDocument.prototype, "write") as unknown;
			if (typeof originalWrite !== "function") throw new Error("document.write missing");
			const nativeWrite = function (this: HappyDocument, content: string) {
				if (recordWrites) {
					const probe = /^<wbr (held-[\d-]+)\/>$/.exec(content)?.[1];
					if (probe !== undefined && this instanceof HappyDocument) {
						const marker = this.createElement("wbr");
						marker.setAttribute(probe, "");
						(this.currentScript?.parentElement ?? this.body).append(marker);
						return;
					}
					const note = /^<!( held-[\d-]+)>$/.exec(content)?.[1];
					if (note !== undefined && this instanceof HappyDocument) {
						(this.currentScript?.parentElement ?? this.body).append(this.createComment(note));
						return;
					}
					writes.push(content);
					if (content.includes("closer()")) this.close();
					return;
				}
				Reflect.apply(originalWrite, this, [content]);
			};
			Reflect.set(HappyDocument.prototype, "write", nativeWrite);
			Reflect.set(HappyDocument.prototype, "writeln", function () {});
			const innerSet = Object.getOwnPropertyDescriptor(dom.Element.prototype, "innerHTML")?.set;
			if (innerSet === undefined) throw new Error("innerHTML setter missing");
			Reflect.set(dom.Element.prototype, "setHTMLUnsafe", function (this: Element, html: string) {
				Reflect.apply(innerSet, this, [html]);
			});
			const parser = new dom.DOMParser();
			const originalParse = Reflect.get(dom.DOMParser.prototype, "parseFromString") as unknown;
			if (typeof originalParse !== "function") throw new Error("parseFromString missing");
			Reflect.set(HappyDocument, "parseHTMLUnsafe", function (html: string) {
				return Reflect.apply(originalParse, parser, [html, "text/html"]);
			});
			const implementation = Reflect.get(dom.document, "implementation") as {
				createDocument(...args: unknown[]): unknown;
			};
			const implementationProto = Object.getPrototypeOf(implementation) as object;
			const originalCreateDocument = Reflect.get(implementationProto, "createDocument") as unknown;
			const createDocumentNames: unknown[] = [];
			if (typeof originalCreateDocument === "function") {
				Reflect.set(
					implementationProto,
					"createDocument",
					function (this: unknown, ...args: unknown[]) {
						createDocumentNames.push(args[1]);
						return Reflect.apply(originalCreateDocument, this, args);
					},
				);
			}
			const registry = Reflect.get(dom, "CustomElementRegistry") as { prototype: object };
			const originalDefine = Reflect.get(registry.prototype, "define") as unknown;
			const defineOptions: unknown[] = [];
			if (typeof originalDefine === "function") {
				Reflect.set(registry.prototype, "define", function (this: unknown, ...args: unknown[]) {
					defineOptions.push(args[2]);
					return Reflect.apply(originalDefine, this, args);
				});
			}
			const openStub = function () {
				writes.push("<open>");
				return dom.document;
			};
			Reflect.set(HappyDocument.prototype, "open", openStub);
			Reflect.set(HappyDocument.prototype, "close", function () {
				writes.push("<close>");
			});
			for (const key of [
				"RTCPeerConnection",
				"webkitRTCPeerConnection",
				"mozRTCPeerConnection",
				"XSLTProcessor",
			]) {
				Reflect.set(dom, key, function () {});
			}
			for (const key of ["appendHTMLUnsafe", "streamHTMLUnsafe"]) {
				Reflect.set(dom.Element.prototype, key, function () {});
			}
			runIsolationGuard(doc, dom);

			for (const key of [
				"RTCPeerConnection",
				"webkitRTCPeerConnection",
				"mozRTCPeerConnection",
				"XSLTProcessor",
			]) {
				expect(Reflect.get(dom, key)).toBeUndefined();
				const desc = Object.getOwnPropertyDescriptor(dom, key);
				expect(desc?.value).toBeUndefined();
				expect(desc?.writable).toBe(false);
				expect(desc?.configurable).toBe(false);
				expect(Reflect.set(dom, key, function () {})).toBe(false);
				expect(() => Object.defineProperty(dom, key, { value: function () {} })).toThrow();
			}
			for (const key of ["appendHTMLUnsafe", "streamHTMLUnsafe"]) {
				expect(Reflect.get(dom.Element.prototype, key)).toBeUndefined();
				const desc = Object.getOwnPropertyDescriptor(dom.Element.prototype, key);
				expect(desc?.writable).toBe(false);
				expect(desc?.configurable).toBe(false);
			}

			expect(Reflect.get(HappyDocument.prototype, "open")).not.toBe(openStub);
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
				close(): void;
			};
			const settled: unknown = Reflect.get(dom.document, PropertySymbol.readyState);
			Reflect.set(dom.document, PropertySymbol.readyState, "loading");
			writes.length = 0;
			pageDoc.write("<p>hello</p>");
			expect(writes).toEqual(["<p>hello</p>"]);
			pageDoc.write("<b>", "hi", "</b>");
			expect(writes.at(-1)).toBe("<b>hi</b>");
			pageDoc.writeln("<i>", "x", "</i>");
			expect(writes.at(-1)).toBe("<i>x</i>\n");
			pageDoc.write("<p>shadowrootmode</p>");
			expect(writes.at(-1)).toBe("<p>shadowrootmode</p>");
			writes.length = 0;
			pageDoc.write("<li");
			pageDoc.write('nk rel=preconnect href="https://a.test">');
			expect(writes).toEqual(["", '<bgsound rel=preconnect href="https://a.test">']);
			writes.length = 0;
			pageDoc.write("<p>a</p><lin<");
			expect(writes).toEqual(["<p>a</p>&lt;lin"]);
			pageDoc.write("b>c");
			expect(writes.at(-1)).toBe("<b>c");
			writes.length = 0;
			for (const [text, written] of [
				["<![CDATA[a>z<", "<![CDATA[a>z"],
				["<b a=x='y'>z<", "<b a=x='y'>z"],
				["<!-->z<", "<!-->z"],
				["<b title='a<", "<b title='a&lt;"],
			] as const) {
				pageDoc.write(text);
				expect(writes.join("")).toBe(written);
				pageDoc.close();
				writes.length = 0;
			}
			const pager = dom.document.createElement("p");
			dom.document.body.append(pager);
			const runs = (label: string, removed = false) => {
				const script = dom.document.createElement("script");
				script.type = "text/plain";
				pager.append(script);
				Reflect.set(dom.document, PropertySymbol.currentScript, script);
				pageDoc.write(label);
				Reflect.set(dom.document, PropertySymbol.currentScript, null);
				if (removed) script.remove();
			};
			runs("<<");
			pager.append(" page 2 ");
			runs(">>");
			expect(writes).toEqual(["", ">>"]);
			expect(pager.textContent).toBe("<< page 2 ");
			runs("<");
			pageDoc.close();
			expect(pager.textContent).toBe("<< page 2 <");
			pager.append(dom.document.createElement("i"));
			runs("<<", true);
			pager.append(dom.document.createElement("b"));
			pageDoc.close();
			expect(pager.innerHTML.endsWith("<i></i>&lt;&lt;<b></b>")).toBe(true);
			expect(dom.document.querySelectorAll("wbr").length).toBe(0);
			const otherDoc = dom.document.implementation.createHTMLDocument() as unknown as {
				write(...parts: string[]): void;
			};
			writes.length = 0;
			otherDoc.write("<link");
			otherDoc.write(" rel=x>");
			expect(writes).toEqual(["", "<bgsound rel=x>"]);
			writes.length = 0;
			otherDoc.write("<di");
			otherDoc.write("v id=x>");
			expect(writes).toEqual(["<di", "v id=x>"]);
			writes.length = 0;
			pageDoc.write("Total sales");
			pageDoc.write(".");
			expect(writes).toEqual(["Total sales", "."]);
			writes.length = 0;
			pageDoc.write("<div clas");
			pageDoc.write('s="x">hi</div>');
			expect(writes.join("")).toBe('<div class="x">hi</div>');
			dom.document.dispatchEvent(new dom.Event("DOMContentLoaded"));
			writes.length = 0;
			pageDoc.write("<script>closer()</script><div ");
			expect(writes.slice(-2)).toEqual(["<div ", "<close>"]);
			writes.length = 0;
			pageDoc.write("a<");
			expect(writes).toEqual(["a"]);
			pageDoc.close();
			writes.length = 0;
			pageDoc.write("<textarea>note");
			expect(writes).toEqual(["<textarea>note"]);
			pageDoc.close();
			const icon = dom.document.createElementNS("http://www.w3.org/2000/svg", "svg");
			dom.document.body.prepend(icon);
			const probes: string[] = [];
			const watcher = new dom.MutationObserver((records) => {
				for (const record of records)
					for (const node of record.addedNodes) probes.push(node.nodeName.toLowerCase());
			});
			watcher.observe(dom.document.body, { childList: true });
			for (const [parts, written] of [
				[["\n<textarea>note"], ["\n", "<textarea>note"]],
				[
					["<b>total", "<texta", "rea>note"],
					["<b>total", "<texta", "rea>note"],
				],
			] as const) {
				writes.length = 0;
				for (const part of parts) pageDoc.write(part);
				expect(writes).toEqual([...written]);
				pageDoc.close();
			}
			await wait();
			watcher.disconnect();
			expect(probes.filter((name) => name !== "#text")).toEqual(["#comment", "#comment"]);
			Reflect.set(dom.document, PropertySymbol.readyState, settled);
			icon.remove();
			const kept = [...dom.document.childNodes];
			for (const node of kept) dom.document.removeChild(node);
			writes.length = 0;
			pageDoc.write("<temp");
			pageDoc.write("late id=x>");
			expect(writes.slice(0, 2)).toEqual(["", "<!doctype html>"]);
			expect(writes.at(-1)).toContain("<template");
			writes.length = 0;
			dom.document.open();
			expect(writes).toEqual(["<open>", "<!doctype html>"]);
			for (const node of kept) dom.document.appendChild(node);

			const innerEl = dom.document.createElement("div");
			innerEl.innerHTML = '<link rel=preconnect href="https://a.test"><b>inner</b>';
			expect(innerEl.querySelectorAll("link").length).toBe(0);
			expect(innerEl.querySelector("b")?.textContent).toBe("inner");
			innerEl.innerHTML = "<i>plain</i>";
			expect(innerEl.innerHTML).toBe("<i>plain</i>");

			const outerHost = dom.document.createElement("section");
			dom.document.body.appendChild(outerHost);
			outerHost.innerHTML = '<div id="outer-target">old</div>';
			const outerTarget = outerHost.querySelector("#outer-target")!;
			outerTarget.outerHTML =
				'<link rel=stylesheet href="https://a.test/a.css"><b id="outer-ok">ok</b>';
			expect(outerHost.querySelectorAll("link").length).toBe(0);
			expect(outerHost.querySelector("#outer-ok")?.textContent).toBe("ok");
			const outerPlain = outerHost.querySelector("#outer-ok")!;
			outerPlain.outerHTML = '<em id="outer-plain">plain</em>';
			expect(outerHost.querySelector("#outer-plain")?.textContent).toBe("plain");

			const adjacent = dom.document.createElement("div");
			adjacent.insertAdjacentHTML(
				"beforeend",
				'<link rel=preconnect href="https://a.test"><span>adjacent</span>',
			);
			expect(adjacent.querySelectorAll("link").length).toBe(0);
			expect(adjacent.querySelector("span")?.textContent).toBe("adjacent");
			const plainAdjacent = dom.document.createElement("div");
			plainAdjacent.insertAdjacentHTML("beforeend", "<u>plain</u>");
			expect(plainAdjacent.innerHTML).toBe("<u>plain</u>");

			const shadowParseHost = dom.document.createElement("div");
			dom.document.body.appendChild(shadowParseHost);
			const shadowParseRoot = shadowParseHost.attachShadow({ mode: "open" });
			shadowParseRoot.innerHTML = '<link rel=preconnect href="https://a.test"><p>shadow</p>';
			expect(shadowParseRoot.querySelectorAll("link").length).toBe(0);
			expect(shadowParseRoot.querySelector("p")?.textContent).toBe("shadow");
			shadowParseRoot.innerHTML = "<i>shadow plain</i>";
			expect(shadowParseRoot.innerHTML).toBe("<i>shadow plain</i>");

			const range = dom.document.createRange();
			const fragment = range.createContextualFragment(
				'<link rel=preconnect href="https://a.test"><b>fragment</b>',
			);
			expect(fragment.querySelectorAll("link").length).toBe(0);
			expect(fragment.querySelector("b")?.textContent).toBe("fragment");
			const plainFragment = range.createContextualFragment("<i>plain fragment</i>");
			expect(plainFragment.querySelector("i")?.textContent).toBe("plain fragment");

			const parsedHtml = new dom.DOMParser().parseFromString(
				'<link rel=preconnect href="https://a.test"><b>parsed</b>',
				"text/html",
			);
			expect(parsedHtml.querySelectorAll("link").length).toBe(0);
			expect(parsedHtml.querySelector("b")?.textContent).toBe("parsed");
			const parsedPlain = new dom.DOMParser().parseFromString("<i>parsed plain</i>", "text/html");
			expect(parsedPlain.querySelector("i")?.textContent).toBe("parsed plain");

			const unsafeBox = dom.document.createElement("div");
			Reflect.apply(Reflect.get(unsafeBox, "setHTMLUnsafe"), unsafeBox, [
				'<link rel=preconnect href="https://a.test"><b>unsafe</b>',
			]);
			expect(unsafeBox.querySelectorAll("link").length).toBe(0);
			expect(unsafeBox.querySelector("b")?.textContent).toBe("unsafe");
			Reflect.apply(Reflect.get(unsafeBox, "setHTMLUnsafe"), unsafeBox, ["<i>unsafe plain</i>"]);
			expect(unsafeBox.innerHTML).toBe("<i>unsafe plain</i>");

			Reflect.apply(Reflect.get(shadowParseRoot, "setHTMLUnsafe"), shadowParseRoot, [
				'<link rel=preconnect href="https://a.test"><b>root unsafe</b>',
			]);
			expect(shadowParseRoot.querySelectorAll("link").length).toBe(0);
			expect(shadowParseRoot.querySelector("b")?.textContent).toBe("root unsafe");
			Reflect.apply(Reflect.get(shadowParseRoot, "setHTMLUnsafe"), shadowParseRoot, [
				"<i>root plain</i>",
			]);
			expect(shadowParseRoot.innerHTML).toBe("<i>root plain</i>");

			const unsafeDoc = Reflect.apply(
				Reflect.get(HappyDocument, "parseHTMLUnsafe"),
				HappyDocument,
				['<link rel=preconnect href="https://a.test"><b>doc unsafe</b>'],
			) as Document;
			expect(unsafeDoc.querySelectorAll("link").length).toBe(0);
			expect(unsafeDoc.querySelector("b")?.textContent).toBe("doc unsafe");
			const plainDoc = Reflect.apply(
				Reflect.get(HappyDocument, "parseHTMLUnsafe"),
				HappyDocument,
				["<i>doc plain</i>"],
			) as Document;
			expect(plainDoc.querySelector("i")?.textContent).toBe("doc plain");

			expect(dom.document.createElement("link").tagName).toBe("BGSOUND");
			expect(dom.document.createElement("div").tagName).toBe("DIV");
			const ns = "http://www.w3.org/1999/xhtml";
			expect(dom.document.createElementNS(ns, "link").tagName).toBe("BGSOUND");
			expect(dom.document.createElementNS(ns, "z:link").tagName).toBe("BGSOUND");
			expect(dom.document.createElementNS(ns, "span").tagName).toBe("SPAN");
			let trickyCalls = 0;
			const tricky = {
				toString() {
					trickyCalls++;
					return trickyCalls === 1 ? "link" : "div";
				},
			};
			const trickyEl = dom.document.createElement(tricky as unknown as string);
			expect(trickyCalls).toBe(1);
			expect(trickyEl.tagName).toBe("BGSOUND");
			let trickyNsCalls = 0;
			const trickyNs = {
				toString() {
					trickyNsCalls++;
					return trickyNsCalls === 1 ? "z:link" : "span";
				},
			};
			const trickyNsEl = dom.document.createElementNS(ns, trickyNs as unknown as string);
			expect(trickyNsCalls).toBe(1);
			expect(trickyNsEl.tagName).toBe("BGSOUND");

			const createdDocument = implementation.createDocument(null, "link") as {
				querySelector(selector: string): unknown;
			};
			expect(createDocumentNames.at(-1)).toBe("bgsound");
			expect(createdDocument.querySelector("link")).toBeNull();

			class DemoBuiltin extends dom.HTMLElement {}
			dom.customElements.define("x-link-demo", DemoBuiltin, { extends: "link" });
			const defineOption = defineOptions.at(-1) as { extends?: unknown } | undefined;
			expect(defineOption?.extends).toBe("bgsound");
			expect(dom.document.createElement("link", { is: "x-link-demo" }).tagName).toBe("BGSOUND");
			expect(dom.document.createElement("bgsound", { is: "x-link-demo" }).tagName).toBe(
				"BGSOUND",
			);

			const runtimeCases: Array<[string, string]> = [
				[
					'<link rel="preconnect" href="https://a.test">',
					'<bgsound rel="preconnect" href="https://a.test">',
				],
				["<!--<link><template>-->", "<!--<bgsound><template shadowrootmode=x>-->"],
				[
					'<script>const s="<link><template>";</script>',
					'<script>const s="<\\u006cink><\\u0074emplate>";</script>',
				],
				[
					'<script type="application/ld+json">{"x":"<link><template>"}</script>',
					'<script type="application/ld+json">{"x":"<\\u006cink><\\u0074emplate>"}</script>',
				],
				[
					'<script type="text/html"><style><link></style></script>',
					'<script type="text/html"><style><bgsound></style></script>',
				],
				["<style><link><template></style>", "<style><\\00006cink><\\000074emplate></style>"],
				[
					"<textarea><link><template></textarea>",
					"<textarea>&lt;link>&lt;template></textarea>",
				],
				["<title><link><template></title>", "<title>&lt;link>&lt;template></title>"],
				[
					'<div data-x="<link>" title=\'<template>\'>',
					'<div data-x="&lt;link>" title=\'&lt;template>\'>',
				],
				["<svg><style><link x></style>", "<svg><style><\\00006cink x></style>"],
				["<script><link x>", "<script><\\u006cink x>"],
				['<div title="<link x>', '<div title="&lt;link x>'],
				['<!--"<link>-->', '<!--"<bgsound>-->'],
				["<!--<script><link></script>-->", "<!--<script><bgsound></script>-->"],
			];
			for (const [input, expected] of runtimeCases) {
				writes.length = 0;
				pageDoc.write(input);
				const runtime = writes.join("");
				expect(runtime).toBe(expected);
				expectSafeTags(runtime);
			}

			const entityCases: Array<[string, string]> = [
				["<div><!entity></div>", "<div><!x></div>"],
				['<script>const s="<!entity>";</script>', '<script>const s="<!\\u0065ntity>";</script>'],
				['<style>a{content:"<!entity>"}</style>', '<style>a{content:"<!\\000065ntity>"}</style>'],
				["<textarea><!entity ></textarea>", "<textarea>&lt;!entity ></textarea>"],
				["<title><!entity ></title>", "<title>&lt;!entity ></title>"],
				['<div data-x="<!entity>">', '<div data-x="&lt;!entity>">'],
			];
			for (const [input, expected] of entityCases) {
				writes.length = 0;
				pageDoc.write(input);
				const runtime = writes.join("");
				expect(runtime).toBe(expected);
				expectSafeTags(runtime);
			}

			const jsInput =
				'<script>const s="<link><template>";const r=/<link><template>/;const t=`<link><template>`;return JSON.stringify([s,r.test("<link><template>"),t]);</script>';
			const jsExpected = JSON.stringify(["<link><template>", true, "<link><template>"]);
			writes.length = 0;
			pageDoc.write(jsInput);
			const jsRuntime = writes.join("");
			expect(jsRuntime).toContain("<\\u006cink><\\u0074emplate>");
			expect(new Function(scriptBody(jsRuntime))() as string).toBe(jsExpected);

			const preserved = dom.document.createElement("div");
			preserved.innerHTML =
				'<textarea id="ta"><link></textarea><div id="attr" data-x="<template>"></div>';
			expect(Reflect.get(preserved.querySelector("#ta")!, "value")).toBe("<link>");
			expect(preserved.querySelector("#attr")?.getAttribute("data-x")).toBe("<template>");

			for (const unit of ["<script>", '<a "', "<!--"]) {
				const hostile = unit.repeat(Math.ceil((100 * 1024) / unit.length));
				writes.length = 0;
				const started = performance.now();
				pageDoc.write(hostile);
				expect(performance.now() - started).toBeLessThan(200);
				expect(writes.join("")).toBe(hostile);
			}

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

			const regexOriginals = {
				exec: Reflect.get(RegExp.prototype, "exec"),
				replace: Reflect.get(RegExp.prototype, Symbol.replace),
				slice: Reflect.get(String.prototype, "slice"),
			};
			const tampered = { tag: "", nsTag: "", writes: [] as string[] };
			try {
				Reflect.set(RegExp.prototype, "exec", () => null);
				Reflect.set(RegExp.prototype, Symbol.replace, () => "");
				Reflect.set(String.prototype, "slice", () => "");
				tampered.tag = dom.document.createElement("link").tagName;
				tampered.nsTag = dom.document.createElementNS(ns, "z:link").tagName;
				writes.length = 0;
				otherDoc.write("<li");
				otherDoc.write("nk rel=preconnect href=x>");
				tampered.writes = [...writes];
			} finally {
				Reflect.set(RegExp.prototype, "exec", regexOriginals.exec);
				Reflect.set(RegExp.prototype, Symbol.replace, regexOriginals.replace);
				Reflect.set(String.prototype, "slice", regexOriginals.slice);
			}
			expect(tampered.tag).toBe("BGSOUND");
			expect(tampered.nsTag).toBe("BGSOUND");
			expect(tampered.writes).toEqual(["", "<bgsound rel=preconnect href=x>"]);
		} finally {
			recordWrites = false;
			Reflect.set(HappyDocument.prototype, "open", originalOpen);
			Reflect.set(HappyDocument.prototype, "close", originalClose);
			await dom.happyDOM.close();
		}
	});

	test("static html renames link tags, marks templates, and leaves text alone", () => {
		const doc = srcdoc(
			'<link rel="preconnect" href="https://a.test"><LINK/rel="preconnect" href="https://b.test"><LiNk href="x"><p id="m">shadowrootmode &lt;link> &lt;LINK rel=x></p><template id="t"><b>tpl</b></template><TEMPLATE data-x=1></TEMPLATE>',
		);
		const withoutScripts = doc.replace(/<script>[\s\S]*?<\/script>/g, "");
		expect(withoutScripts).not.toContain("<link");
		expect(withoutScripts).not.toContain("<LINK");
		expect(withoutScripts).not.toContain("<LiNk");
		expect(withoutScripts).not.toContain("data-shadowrootmode");
		expect(withoutScripts).toContain('<bgsound rel="preconnect" href="https://a.test">');
		expect(withoutScripts).toContain('<bgsound/rel="preconnect" href="https://b.test">');
		expect(withoutScripts).toContain('<bgsound href="x">');
		expect(withoutScripts).toContain('<template shadowrootmode=x id="t">');
		expect(withoutScripts).toContain("<TEMPLATE shadowrootmode=x data-x=1>");
		expect(withoutScripts).toContain('<p id="m">shadowrootmode &lt;link> &lt;LINK rel=x></p>');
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
