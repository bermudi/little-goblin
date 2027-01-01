import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { UiLeafProps } from "../../../src/agent/tools/ui-schema.ts";
import { FRAME_PATH, FRAME_POLICY } from "../../../src/frame-policy.ts";
import { isObject } from "../../../src/narrow.ts";
import { neutralizeTags, tagNeutralizer } from "./neutralize-tags.ts";

// base-uri 'none' pins resolution as belt: the click guard sets
// location.hash verbatim without resolving hrefs, but no static or
// script-inserted <base href> should ever be usable anyway.
// media-src data:+blob: lets a generated document embed audio/video it
// carries or builds itself — still no network, still an opaque origin.
const CSP = `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">`;

const ISOLATION_GUARD = `<script>(function(){
var D=Object.defineProperty,G=Object.getOwnPropertyDescriptor,U=Function.prototype.call.bind.bind(Function.prototype.call);
function put(o,k,v){if(o&&k in o)D(o,k,{value:v,writable:false,configurable:false})}
put(window,"RTCPeerConnection");put(window,"webkitRTCPeerConnection");put(window,"mozRTCPeerConnection");put(window,"XSLTProcessor");
var exec=U(RegExp.prototype.exec),cut=U(String.prototype.slice),lower=U(String.prototype.toLowerCase);
var hasHtml=/html/i;
function hide(o){
	if(!o)return;
	var ns=Object.getOwnPropertyNames(o);
	for(var i=0;i<ns.length;i++){
		var k=ns[i];
		if(!exec(hasHtml,k))continue;
		var l=lower(k);
		if(l==="innerhtml"||l==="outerhtml"||l==="insertadjacenthtml")continue;
		if(l==="sethtml"||l==="sethtmlunsafe"||l==="parsehtml"||l==="parsehtmlunsafe"||l==="gethtml")continue;
		put(o,k);
	}
}
hide(Element.prototype);hide(HTMLElement.prototype);hide(ShadowRoot.prototype);
hide(Document.prototype);hide(DocumentFragment.prototype);hide(CharacterData.prototype);
hide(Node.prototype);hide(Range.prototype);hide(Document);hide(Element);hide(ShadowRoot);
var E=Element.prototype,S=ShadowRoot.prototype,P=Document.prototype,M=MutationObserver;
var observe=U(M.prototype.observe),drop=U(E.remove),findIn=U(DocumentFragment.prototype.querySelector),findDoc=U(P.querySelector);
function watch(root,find){observe(new M(function(){for(var f;(f=find(root,"iframe,frame"))!==null;)drop(f)}),root,{__proto__:null,childList:true,subtree:true})}
watch(document,findDoc);
function room(n){return n?room(n-1)+1:0}
if(E.attachShadow){var attach=U(E.attachShadow);put(E,"attachShadow",function attachShadow(o){room(200);var r=attach(this,{__proto__:null,mode:o.mode,delegatesFocus:!!o.delegatesFocus,slotAssignment:o.slotAssignment==="manual"?"manual":"named"});watch(r,findIn);return r})}
var clean0=(${tagNeutralizer.toString()})(exec,cut,lower);
function clean(h){return clean0(""+h)}
function text(h){return h===null?"":clean(h)}
function setter(o,k){var d=o&&G(o,k);if(!d||!d.set)return;var set=U(d.set);D(o,k,{get:d.get,set:function(h){set(this,text(h))},enumerable:true,configurable:false})}
setter(E,"innerHTML");setter(E,"outerHTML");setter(S,"innerHTML");
function wrap(o,k,i){if(!o||!(k in o))return;var f=o[k],a=U(f);put(o,k,i===0?function(h,x){return arguments.length<2?a(this,clean(h)):a(this,clean(h),x)}:i===1?function(x,h){return a(this,x,clean(h))}:function(x,y,h){return a(this,x,y,h===undefined?h:clean(h))})}
wrap(E,"insertAdjacentHTML",1);wrap(Range.prototype,"createContextualFragment",0);wrap(DOMParser.prototype,"parseFromString",0);wrap(P,"execCommand",2);
wrap(E,"setHTML",0);wrap(S,"setHTML",0);wrap(Document,"parseHTML",0);wrap(E,"setHTMLUnsafe",0);wrap(S,"setHTMLUnsafe",0);wrap(Document,"parseHTMLUnsafe",0);
function name(n){n=""+n;var l=lower(n);return l==="link"||cut(l,-5)===":link"?"bgsound":n}
var make=U(P.createElement),makeNS=U(P.createElementNS);
put(P,"createElement",function createElement(n,o){return o===undefined?make(this,name(n)):make(this,name(n),o)});
put(P,"createElementNS",function createElementNS(s,n,o){return o===undefined?makeNS(this,s,name(n)):makeNS(this,s,name(n),o)});
var I=DOMImplementation.prototype,makeDoc=U(I.createDocument);put(I,"createDocument",function createDocument(s,n,t){return makeDoc(this,s,n===null?n:name(n),t===undefined?null:t)});
if(window.CustomElementRegistry){var R=CustomElementRegistry.prototype,define=U(R.define);put(R,"define",function(n,c,o){var x=o==null?undefined:o.extends;if(x!==undefined)x=name(x);return x===undefined?define(this,n,c):define(this,n,c,{__proto__:null,extends:x})})}
var N=Node.prototype;function getter(o,k){return U(G(o,k).get)}
var write=U(P.write),shut=U(P.close),running=getter(P,"currentScript"),bodyOf=getter(P,"body"),parentOf=getter(N,"parentNode"),lastOf=getter(N,"lastChild"),firstOf=getter(N,"firstChild"),beforeOf=getter(N,"previousSibling"),kindOf=getter(N,"nodeType"),insert=U(N.insertBefore),newText=U(P.createTextNode),read=getter(CharacterData.prototype,"data"),fill=U(CharacterData.prototype.insertData),pull=U(CharacterData.prototype.remove);
var allDoc=U(P.querySelectorAll),allIn=U(DocumentFragment.prototype.querySelectorAll),contentOf=getter(HTMLTemplateElement.prototype,"content"),nameOf=getter(E,"tagName");
var probe="held-"+cut(""+Math.random(),2),letter=/[a-z]/i,raws=/^(?:script|style|textarea|title|xmp|iframe|noembed|noframes)$/,held=null,scan=null;
function risky(s){var p=s.length;for(;;){var k=p-1;while(k>=0&&p-k<=9&&s[k]!=="<")k--;if(k<0||s[k]!=="<")return p;var w=lower(cut(s,k+1,p)),n=w.length;if(w!==cut("link",0,n)&&w!==cut("template",0,n))return p;p=k}}
function escaped(t){var o="";for(var i=0;i<t.length;i++)o+=t[i]==="<"?"&lt;":t[i];return o}
function fresh(by){return {by:by,mode:0,size:0,name:"",naming:false,quote:"",last:"",dashes:0,note:false,raw:"",end:"",count:0}}
function feed(t,s){
	for(var i=0;i<s.length;i++){
		var c=s[i];
		if(t.mode===2){t.count++;t.end=cut(t.end+c,-t.raw.length-2);if(lower(t.end)==="</"+t.raw){t.mode=1;t.size=2;t.name="";t.naming=false;t.quote="";t.note=false;t.last=""}continue}
		if(t.mode===0){if(c==="<"){t.mode=1;t.size=1;t.name="";t.naming=true;t.quote="";t.note=false;t.last="<";t.dashes=0}continue}
		t.size++;
		if(t.size===2&&exec(letter,c)===null&&c!=="/"&&c!=="!"&&c!=="?"){t.mode=0;i--;continue}
		if(t.size===2&&c==="!"){t.name="!";t.last=c;continue}
		if(t.name==="!"&&(t.size===3||t.size===4)){t.note=c==="-"&&(t.size===3||t.note);if(t.size===4&&t.note){t.dashes=0;continue}}
		if(t.note&&t.size>4){if(c==="-")t.dashes++;else{if(c===">"&&t.dashes>=2)t.mode=0;t.dashes=0}continue}
		if(t.quote!==""){if(c===t.quote)t.quote="";t.last=c;continue}
		if(c===">"){t.mode=0;var n=lower(t.name);if(exec(raws,n)!==null){t.mode=2;t.raw=n;t.end="";t.count=0}continue}
		if(t.naming){if(c===" "||c==="\\t"||c==="\\n"||c==="\\f"||c==="\\r"||c==="/"){if(t.size>2)t.naming=false;else t.name="/"}else t.name+=c}
		else if((c==='"'||c==="'")&&t.last==="=")t.quote=c;
		if(c!==" "&&c!=="\\t"&&c!=="\\n"&&c!=="\\f"&&c!=="\\r")t.last=c;
	}
}
function seek(root,find,all){
	var e=find(root,"["+probe+"]");if(e!==null)return e;
	for(var l=all(root,"template"),i=l.length-1;i>=0&&e===null;i--)e=seek(contentOf(l[i]),findIn,allIn);
	return e;
}
function place(h,t){
	var box=null,next=null,e=null;
	if(t.mode!==2){write(document,"<wbr "+probe+">");next=seek(document,findDoc,allDoc)}
	if(next!==null)box=parentOf(next);else if(h.by===null&&t.mode!==2)return false;
	else for(e=bodyOf(document)||document;e;){box=e;e=lastOf(kindOf(e)===1&&nameOf(e)==="TEMPLATE"?contentOf(e):e);while(e&&kindOf(e)!==1)e=beforeOf(e)}
	var spot=next===null?lastOf(box):beforeOf(next);
	if(!spot||kindOf(spot)!==3)spot=insert(box,newText(document,""),next);
	h.spot=spot;h.at=read(spot).length;if(t.mode===2&&h.at<t.count)h.at=t.count;if(next!==null)drop(next);
	return true;
}
function settle(){
	var h=held;held=null;if(h===null)return;
	if(h.spot){var n=read(h.spot).length;fill(h.spot,h.at<n?h.at:n,h.tail);return}
	var body=h.doc===document?bodyOf(document):null;
	if(body)insert(body,newText(document,h.tail),firstOf(body));else write(h.doc,escaped(h.tail));
}
function writer(k,end){put(P,k,function(){
	var s="",i,mine=this===document,by=running(document);for(i=0;i<arguments.length;i++)s+=arguments[i];
	if(held!==null&&held.doc===this&&held.by===by){s=held.tail+s;if(held.spot&&read(held.spot)==="")pull(held.spot);held=null}else settle();
	s=clean(s+end);var p=risky(s),q=p;
	if(by===null&&mine&&p<s.length){q=s.length-1;while(s[q]!=="<")q--}
	var tail=cut(s,q),t=null;s=cut(s,0,p)+escaped(cut(s,p,q));
	if(mine){t=scan!==null&&scan.by===by?scan:fresh(by);feed(t,s);if(tail!==""&&t.mode===1){s+=escaped(tail);tail=""}}
	write(this,s);
	if(mine)scan=t;
	if(tail!==""){settle();var h={doc:this,by:by,tail:tail,spot:null,at:0};if(!mine||place(h,t))held=h}
})}
put(P,"close",function close(){settle();if(this===document)scan=null;shut(this)});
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
	const body = neutralizeTags(
		html.replace(/<meta\b[^>]*http-equiv\s*=\s*(["'])?\s*refresh\s*\1[^>]*>/gi, ""),
	);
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
