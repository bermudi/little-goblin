import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { UiLeafProps } from "../../../src/agent/tools/ui-schema.ts";
import { FRAME_PATH, FRAME_POLICY } from "../../../src/frame-policy.ts";
import { isObject } from "../../../src/narrow.ts";

// base-uri 'none' pins resolution as belt: the click guard sets
// location.hash verbatim without resolving hrefs, but no static or
// script-inserted <base href> should ever be usable anyway.
// media-src data:+blob: lets a generated document embed audio/video it
// carries or builds itself — still no network, still an opaque origin.
const CSP = `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">`;

const ISOLATION_GUARD = `<script>(function(){
var D=Object.defineProperty,U=Function.prototype.call.bind.bind(Function.prototype.call);
function put(o,k,v){if(o&&k in o)D(o,k,{value:v,writable:false,configurable:false})}
put(window,"RTCPeerConnection");put(window,"webkitRTCPeerConnection");put(window,"mozRTCPeerConnection");
var E=Element.prototype,S=ShadowRoot.prototype,P=Document.prototype,M=MutationObserver;
var observe=U(M.prototype.observe),drop=U(E.remove),findIn=U(DocumentFragment.prototype.querySelector),findDoc=U(P.querySelector);
function watch(root,find){observe(new M(function(){for(var f;(f=find(root,"iframe,frame"))!==null;)drop(f)}),root,{__proto__:null,childList:true,subtree:true})}
watch(document,findDoc);
function room(n){return n?room(n-1)+1:0}
if(E.attachShadow){var attach=U(E.attachShadow);put(E,"attachShadow",function attachShadow(o){room(200);var r=attach(this,{__proto__:null,mode:o.mode,delegatesFocus:!!o.delegatesFocus,slotAssignment:o.slotAssignment==="manual"?"manual":"named"});watch(r,findIn);return r})}
var inE=U(Object.getOwnPropertyDescriptor(E,"innerHTML").set),inS=U(Object.getOwnPropertyDescriptor(S,"innerHTML").set);
put(E,"setHTMLUnsafe",function setHTMLUnsafe(h){inE(this,h)});put(S,"setHTMLUnsafe",function setHTMLUnsafe(h){inS(this,h)});
var parser=new DOMParser,parse=U(DOMParser.prototype.parseFromString);put(Document,"parseHTMLUnsafe",function parseHTMLUnsafe(h){return parse(parser,h,"text/html")});
var lower=U(String.prototype.toLowerCase),has=U(String.prototype.includes),ends=U(String.prototype.endsWith),cut=U(String.prototype.slice),word="shadowrootmode";
function writer(name,tail){var native=U(P[name==="writeln"?"write":name]);put(P,name,function(){var s="",i;for(i=0;i<arguments.length;i++)s+=arguments[i];s+=tail;var l=lower(s);if(has(l,word))return;for(i=1;i<word.length;i++)if(ends(l,cut(word,0,i))){s+=" ";break}native(this,s)})}
writer("write","");writer("writeln","\\n");
})()</script>`;

// documentElement.scrollHeight can't drop below the frame's own
// viewport — a one-way ratchet — so measure body bounds instead
// (html,body are height:auto below). <body> may not exist when this
// runs; observe after DOMContentLoaded.
const RESIZE = `<script>addEventListener("DOMContentLoaded",function(){new ResizeObserver(function(){parent.postMessage({goblinUiHeight:Math.ceil(document.body.getBoundingClientRect().height)},"*")}).observe(document.body)})</script>`;

// In-page anchors still work, but no anchor click ever navigates:
// every a[href] click is canceled, and a leading-# href is written to
// this document's own location.hash — same-document, resolved against
// neither <base> nor the inherited parent URL. Capture phase — the
// document's own handlers must not get to run the default first.
const NAVIGATION_GUARD = `<script>
document.addEventListener("click",function(e){var t=e.target;if(!(t instanceof Element))return;var a=t.closest("a[href]");if(a){e.preventDefault();var h=a.getAttribute("href")||"";if(h.charAt(0)==="#")location.hash=h}},true);
document.addEventListener("dragstart",function(e){var t=e.target;if(t instanceof Element&&t.closest("a[href]"))e.preventDefault()},true);
function isRefresh(m){return m.tagName==="META"&&(m.getAttribute("http-equiv")||"").toLowerCase()==="refresh"}
new MutationObserver(function(ms){for(var i=0;i<ms.length;i++){var m=ms[i];if(m.type==="attributes"){if(isRefresh(m.target))m.target.remove();continue}for(var j=0;j<m.addedNodes.length;j++){var n=m.addedNodes[j];if(n.nodeType!==1)continue;if(isRefresh(n)){n.remove();continue}var q=n.querySelectorAll("meta");for(var k=0;k<q.length;k++)if(isRefresh(q[k]))q[k].remove()}}}).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["http-equiv"]});
</script>`;

// App tokens are CSS custom properties — the sandboxed document can't
// see them, so they're baked in as literals at render time. Text color
// is NOT baked: a theme flip while the frame is mounted would strand
// dark-theme text on a light page. CanvasText follows the frame's own
// color-scheme, which tracks the system theme the app follows too.
// body is flow-root so a last child's margin can't collapse out of the
// measured box and clip the frame.
function baseStyle(): string {
	const fallback = { font: "system-ui, sans-serif", accent: "LinkText" };
	let vars = fallback;
	if (typeof document !== "undefined" && typeof getComputedStyle === "function") {
		const cs = getComputedStyle(document.documentElement);
		vars = {
			font: cs.getPropertyValue("--font-sans") || fallback.font,
			accent: cs.getPropertyValue("--app-accent") || fallback.accent,
		};
	}
	return `<style>:root{color-scheme:light dark}*{box-sizing:border-box}html,body{margin:0;padding:0;height:auto;background:transparent;color:CanvasText;font-family:${vars.font};font-size:13px;line-height:1.45}body{display:flow-root}a{color:${vars.accent}}button,input,select,textarea{font:inherit;color:inherit}</style>`;
}

export function srcdoc(html: string): string {
	// The CSP meta leads — anything before it would execute ungated.
	// Meta refresh is declarative navigation — CSP can't gate it — so it
	// is stripped before the document ever exists (quoted or bare
	// http-equiv values, attributes in any order).
	const body = html
		.replace(/<meta\b[^>]*http-equiv\s*=\s*(["'])?\s*refresh\s*\1[^>]*>/gi, "")
		.replace(/shadowrootmode/gi, "data-shadowrootmode");
	return `<!doctype html>${CSP}${ISOLATION_GUARD}${baseStyle()}${RESIZE}${NAVIGATION_GUARD}${body}`;
}

export function SandboxFrame({
	doc,
	title,
	className,
	style,
	onMessage,
}: {
	doc: string;
	title: string;
	className?: string | undefined;
	style?: CSSProperties | undefined;
	onMessage?: ((data: unknown) => void) | undefined;
}) {
	const ref = useRef<HTMLIFrameElement>(null);
	const onMessageRef = useRef(onMessage);
	onMessageRef.current = onMessage;

	useLayoutEffect(() => {
		const onWindowMessage = (e: MessageEvent) => {
			const win = ref.current?.contentWindow;
			if (win === null || win === undefined || e.source !== win) return;
			const data: unknown = e.data;
			if (isObject(data) && data.goblinFrame === "ready") {
				win.postMessage({ goblinDocument: doc }, "*");
				return;
			}
			onMessageRef.current?.(data);
		};
		window.addEventListener("message", onWindowMessage);
		return () => window.removeEventListener("message", onWindowMessage);
	}, [doc]);

	return (
		<iframe
			key={doc}
			ref={ref}
			className={className}
			sandbox="allow-scripts"
			src={FRAME_PATH}
			title={title}
			style={style}
		/>
	);
}

export function HtmlFrame({ leaf }: { leaf: UiLeafProps<"html"> }) {
	const [height, setHeight] = useState(360);
	const doc = useMemo(() => srcdoc(leaf.html), [leaf.html]);

	return (
		<div className="ui-html">
			<SandboxFrame
				className="ui-html-frame"
				title={leaf.title}
				doc={doc}
				style={{ height }}
				onMessage={(data) => {
					// Only this frame's own reports count — any window can
					// postMessage us a goblinUiHeight.
					const h = isObject(data) ? data.goblinUiHeight : undefined;
					if (typeof h === "number" && Number.isFinite(h)) {
						setHeight(Math.min(900, Math.max(80, h)));
					}
				}}
			/>
		</div>
	);
}
