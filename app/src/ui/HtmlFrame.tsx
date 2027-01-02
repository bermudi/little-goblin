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
var parse=U(G(E,"innerHTML").set);setter(E,"innerHTML");setter(E,"outerHTML");setter(S,"innerHTML");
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
var write=U(P.write),shut=U(P.close),running=getter(P,"currentScript"),stage=getter(P,"readyState"),bodyOf=getter(P,"body"),parentOf=getter(N,"parentNode"),lastOf=getter(N,"lastChild"),firstOf=getter(N,"firstChild"),beforeOf=getter(N,"previousSibling"),kindOf=getter(N,"nodeType"),insert=U(N.insertBefore),newText=U(P.createTextNode),read=getter(CharacterData.prototype,"data"),fill=U(CharacterData.prototype.insertData),pull=U(CharacterData.prototype.remove);
var allDoc=U(P.querySelectorAll),allIn=U(DocumentFragment.prototype.querySelectorAll),contentOf=getter(HTMLTemplateElement.prototype,"content"),nameOf=getter(E,"tagName"),spaceOf=getter(E,"namespaceURI"),walk=U(P.createTreeWalker),step=U(Object.getPrototypeOf(walk(document,document)).nextNode),trim=U(CharacterData.prototype.deleteData),find=U(String.prototype.indexOf),namesOf=U(E.getAttributeNames),valueOf=U(E.getAttribute),assign=U(E.setAttribute),unset=U(E.removeAttribute),quiet=U(M.prototype.disconnect);
var probe="held-"+cut(""+Math.random(),2),letter=/[a-z]/i,raws=/^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)$/,held=null,scan=null,marks=0;
function risky(s){var p=s.length;for(;;){var k=p-1;while(k>=0&&p-k<=9&&s[k]!=="<")k--;if(k<0||s[k]!=="<")return p;var w=lower(cut(s,k+1,p)),n=w.length;if(w!==cut("link",0,n)&&w!==cut("template",0,n))return p;p=k}}
function escaped(t){var o="";for(var i=0;i<t.length;i++)o+=t[i]==="<"?"&lt;":t[i];return o}
function fresh(by){return {by:by,mode:"data",name:"",closing:false,quote:"",raw:"",end:"",text:"",nested:0,cr:false,foreign:false,alien:false,known:allDoc(document,"script")}}
function resumes(t,by){if(t===null)return false;if(t.by===by)return true;if(by===null||t.mode==="data")return false;for(var i=0;i<t.known.length;i++)if(t.known[i]===by)return true;return false}
function gap(c){return c===" "||c==="\\t"||c==="\\n"||c==="\\f"||c==="\\r"}
var drawn=false,inTag=/^(?:name|gap|attr|after|equals|value|quoted)$/;
var rawNames="script,style,textarea,title,xmp,iframe,noembed,noframes,noscript,plaintext,";
function maybeRaw(t){return t.mode==="name"?find(","+rawNames,","+lower(t.name))>=0:exec(raws,lower(t.name))!==null}
function mixed(){return drawn||findDoc(document,"svg,math,template")!==null}
function tagEnd(t){var n=lower(t.name);t.mode="data";if(n==="svg"||n==="math")drawn=true;if(!t.closing&&exec(raws,n)!==null){t.mode="raw";t.raw=n;t.end="";t.text="";t.nested=0;t.cr=false}}
function feedRaw(t,c){
	var e=lower(t.end),stop=gap(c)||c==="/"||c===">",shutting=stop&&cut(e,-t.raw.length-2)==="</"+t.raw;
	if(c!=="\\n"||!t.cr)t.text+=c==="\\r"?"\\n":c;
	t.cr=c==="\\r";t.end=cut(t.end+c,-12);
	if(t.raw==="plaintext")return;
	if(t.raw==="script"){
		if(t.nested===2){if(shutting)t.nested=1;else if(c===">"&&cut(e,-2)==="--")t.nested=0;return}
		if(t.nested===1&&stop&&cut(e,-7)==="<script"){t.nested=2;return}
		if(c==="-"&&cut(e,-3)==="<!-")t.nested=1;else if(c===">"&&cut(e,-2)==="--")t.nested=0;
	}
	if(shutting){t.name=t.raw;t.closing=true;t.mode=c===">"?"data":"gap"}
}
function feed(t,s){
	for(var i=0;i<s.length;i++){
		var c=s[i],m=t.mode;
		if(m==="raw")feedRaw(t,c);
		else if(m==="data"){if(c==="<")t.mode="open"}
		else if(m==="open"){
			if(exec(letter,c)!==null){t.mode="name";t.name=c;t.closing=false}
			else if(c==="/")t.mode="openEnd";
			else if(c==="!"){t.mode="mark";t.name=""}
			else if(c==="?")t.mode="bogus";
			else{t.mode="data";i--}
		}
		else if(m==="openEnd"){if(exec(letter,c)!==null){t.mode="name";t.name=c;t.closing=true}else t.mode=c===">"?"data":"bogus"}
		else if(m==="mark"){
			var n=t.name+c;t.name=n;
			if(n==="--"){t.mode="comment";t.end=""}
			else if(n==="[CDATA["){t.mode=t.foreign?"cdata":"bogus";t.end=""}
			else if(n!=="-"&&n!==cut("[CDATA[",0,n.length)){t.mode="bogus";i--}
		}
		else if(m==="bogus"){if(c===">")t.mode="data"}
		else if(m==="comment"){if(c===">"&&(t.end===""||t.end==="-"||cut(t.end,-2)==="--"||cut(t.end,-3)==="--!"))t.mode="data";else t.end=cut(t.end+c,-4)}
		else if(m==="cdata"){if(c===">"&&t.end==="]]")t.mode="data";else t.end=cut(t.end+c,-2)}
		else if(m==="quoted"){if(c===t.quote)t.mode="gap"}
		else if(c===">")tagEnd(t);
		else if(m==="name"){if(gap(c)||c==="/")t.mode="gap";else t.name+=c}
		else if(m==="value"){if(gap(c))t.mode="gap"}
		else if(m==="equals"){if(c==='"'||c==="'"){t.mode="quoted";t.quote=c}else if(!gap(c))t.mode="value"}
		else if(c==="/")t.mode="gap";
		else if(gap(c)){if(m==="attr")t.mode="after"}
		else if(c==="="&&m!=="gap")t.mode="equals";
		else t.mode="attr";
	}
}
function seek(root,find,all,key){
	var e=find(root,"wbr["+key+"]");if(e!==null)return e;
	for(var l=all(root,"template"),i=l.length-1;i>=0&&e===null;i--)if(isRaw(l[i],"template"))e=seek(contentOf(l[i]),findIn,allIn,key);
	return e;
}
function rawLength(t){
	if(t.raw!=="textarea"&&t.raw!=="title")return t.text.length;
	var d=make(document,"div");parse(d,"<"+t.raw+">"+t.text);
	var n=firstOf(firstOf(d));return n===null?0:read(n).length;
}
function each(root,all,visit){
	if(visit(root,all))return true;
	for(var l=all(root,"template"),i=0;i<l.length;i++)if(isRaw(l[i],"template")&&each(contentOf(l[i]),allIn,visit))return true;
	return false;
}
function spanOf(v,key){
	var i=find(v,key),j=i+key.length;if(i<0)return null;
	if(i>2&&cut(v,i-3,i)==="<! "&&v[j]===">")return {from:i-3,to:j+1};
	if(i>4&&cut(v,i-5,i)==="<wbr "){i-=5;if(v[j]==="/")j++;if(v[j]===">")j++}
	return {from:i,to:j};
}
function cutOut(h,key){return each(document,allDoc,function(root){
	for(var w=walk(document,root,196),n;(n=step(w))!==null;){
		var p=spanOf(read(n),key);if(p===null)continue;
		trim(n,p.from,p.to-p.from);h.spot=n;h.at=p.from;return true;
	}
	return false;
})}
function moor(h,e){
	var box=parentOf(e),spot=beforeOf(e);
	if(!spot||kindOf(spot)!==3)spot=insert(box,newText(document,""),e);
	h.spot=spot;h.at=read(spot).length;drop(e);
}
function inValue(key,tail){var found=false;each(document,allDoc,function(root,all){
	for(var l=all(root,"*"),i=0;i<l.length;i++)for(var ns=namesOf(l[i]),k=0;k<ns.length;k++){
		if(find(ns[k],key)>=0){unset(l[i],ns[k]);if(k>0&&(ns[k-1]==="<wbr"||ns[k-1]==="<!"))unset(l[i],ns[k-1]);found=true;continue}
		var v=valueOf(l[i],ns[k]),p=v===null?null:spanOf(v,key);
		if(p!==null){assign(l[i],ns[k],cut(v,0,p.from)+tail+cut(v,p.to));found=true}
	}
	return false;
});return found}
function isRaw(e,raw){if(!e||kindOf(e)!==1)return false;var n=nameOf(e);return n!==raw&&lower(n)===raw}
function openRaw(raw){
	for(var box=null,moved=null,e=bodyOf(document)||document;e;){
		box=e;if(isRaw(e,"table")&&isRaw(beforeOf(e),raw))moved=beforeOf(e);
		e=lastOf(isRaw(e,"template")?contentOf(e):e);while(e&&kindOf(e)!==1)e=beforeOf(e);
	}
	return kindOf(box)===1&&lower(nameOf(box))===raw?box:moved;
}
function place(h,t){
	var key=probe+"-"+marks+++"-",raw=t.mode==="raw",box=raw?openRaw(t.raw):null;
	if(box!==null){
		var spot=lastOf(box),n=rawLength(t);if(!spot||kindOf(spot)!==3)spot=insert(box,newText(document,""),null);
		h.spot=spot;h.at=read(spot).length;if(n>h.at)h.at=n;
		return;
	}
	if(raw&&t.raw==="script")return;
	if(t.mode==="data"&&bodyOf(document)===null){
		if(findDoc(document,"template")===null)return;
		var p=landing();if(p!==undefined&&(p===null||kindOf(p)===9||isRaw(p,"html")||isRaw(p,"head")))return;
	}
	var mark=raw||t.mode==="cdata"?key:"<wbr "+key+"/>",e;
	write(document,mark);e=seek(document,findDoc,allDoc,key);
	if(e!==null)moor(h,e);else if(!cutOut(h,key))h.key=key
}
var late=null,tidy=new M(function(){sweep(false)});
function putBack(h,last){
	if(h.key===""){var n=read(h.spot).length;if(n<h.at&&!last)return false;fill(h.spot,h.at<n?h.at:n,h.tail);return true}
	var e=seek(document,findDoc,allDoc,h.key);
	if(e!==null)moor(h,e);else if(!cutOut(h,h.key))return inValue(h.key,h.tail);
	if(h.own&&kindOf(h.spot)===8&&read(h.spot)===" ")pull(h.spot);else fill(h.spot,h.at,h.tail);
	return true;
}
function queue(h){
	h.next=null;
	if(late===null){late=h;observe(tidy,document,{__proto__:null,childList:true,subtree:true,characterData:true})}
	else{for(var l=late;l.next!==null;)l=l.next;l.next=h}
}
function unmark(h,tail){h.tail=tail;if(late!==null&&h.key===""||!putBack(h,false))queue(h)}
function sweep(last,ended){var l=late,n;late=null;if(l!==null)quiet(tidy);for(;l!==null;l=n){n=l.next;if(!putBack(l,last)&&!ended)queue(l)}}
var host=/^(?:foreignobject|desc|title|mi|mo|mn|ms|mtext)$/,coded=/^(?:text\\/html|application\\/xhtml\\+xml)$/i;
function landing(){
	var key=probe+"-"+marks+++"-",e=null;write(document,"<! "+key+">");
	each(document,allDoc,function(root){for(var w=walk(document,root,128),n;(n=step(w))!==null;)if(read(n)===" "+key){e=n;return true}return false});
	if(e===null){unmark({key:key,own:true},"");return}
	var p=parentOf(e);pull(e);return p;
}
function inForeign(child){
	var p=landing();if(!p||kindOf(p)!==1||spaceOf(p)==="http://www.w3.org/1999/xhtml")return false;
	var n=lower(nameOf(p));return !child||exec(host,n)===null&&(n!=="annotation-xml"||exec(coded,valueOf(p,"encoding")||"")===null);
}
function alien(){return (!loaded||stage(document)==="loading")&&mixed()&&inForeign(true)}
function pass(t,s){
	if(s==="")return t;
	scan=t;write(document,s);if(scan===t)return t;
	var n=scan===null?fresh(t.by):scan;
	if(n.mode==="raw"&&held!==null&&held.by===n.by)n.text+=n.raw==="textarea"||n.raw==="title"?escaped(held.tail):held.tail;
	n.by=t.by;return n;
}
function track(t,s){
	for(var at=0,from=-1,i=0;i<s.length;i++){
		if(t.mode==="data"&&s[i]==="<"&&s[i+1]==="!"&&(i+2===s.length||s[i+2]==="[")){t=pass(t,cut(s,at,i));at=i;if(t.mode==="data")t.foreign=inForeign(false)}
		var was=t.mode;if(was==="data"&&s[i]==="<"){from=i;t.alien=false}feed(t,s[i]);
		if(t.mode==="raw"&&was!=="raw"){
			if(from>=0&&mixed()){t=pass(t,cut(s,at,from));at=from;t.alien=alien()}
			if(t.alien)t.mode="data";
		}
		if(t.mode==="data"&&t.closing&&lower(t.name)==="script"){t.name="";t=pass(t,cut(s,at,i+1));at=i+1}
	}
	if(from>=0&&!t.closing&&exec(inTag,t.mode)!==null&&maybeRaw(t)&&mixed()){t=pass(t,cut(s,at,from));at=from;t.alien=alien()}
	return {state:t,rest:cut(s,at)};
}
function settle(){
	var h=held;held=null;if(h===null)return;
	if(h.spot||h.key!==""){unmark(h,h.tail);return}
	var body=h.doc===document?bodyOf(document):null;
	if(body)insert(body,newText(document,h.tail),firstOf(body));else write(h.doc,escaped(h.tail));
}
var depth=0,loaded=false,ending=false,gecko="mozInnerScreenX" in window;
function standard(){if(!gecko&&firstOf(document)===null)write(document,"<!doctype html>")}
function idle(){return depth===0&&(loaded||running(document)===null)}
function writer(k,end){put(P,k,function(){depth++;try{
	var s="",i,mine=this===document,by=running(document);for(i=0;i<arguments.length;i++)s+=arguments[i];
	if(held!==null&&held.doc===this&&held.by===by){s=held.tail+s;if(held.spot&&late===null&&read(held.spot)==="")pull(held.spot);if(held.key!=="")unmark(held,"");held=null}else settle();
	s=clean(s+end);var p=risky(s),q=p;
	if(by===null&&mine&&p<s.length){q=s.length-1;while(s[q]!=="<")q--}
	var tail=cut(s,q),t=null;s=cut(s,0,p)+escaped(cut(s,p,q));
	if(mine){if(stage(document)!=="loading"){drawn=false;write(document,"");standard()}t=resumes(scan,by)?scan:fresh(by);t.by=by;var run=track(t,s);t=run.state;s=run.rest;if(tail!==""&&t.mode!=="data"&&t.mode!=="raw"&&t.mode!=="cdata"){s+=escaped(tail);tail=""}}
	write(this,s);
	if(mine)scan=t;
	if(tail!==""){settle();var h={doc:this,by:by,tail:tail,spot:null,at:0,key:""};if(mine)place(h,t);held=h}
}finally{depth--;if(depth===0&&ending){ending=false;finish(document)}}})}
function finish(doc){var end=idle(),after=held!==null&&held.doc===doc&&held.spot;if(!after)settle();if(doc===document&&end)scan=null;shut(doc);if(after)settle();sweep(end)}
put(P,"close",function close(){if(this===document&&depth>0&&loaded&&!gecko)ending=true;else finish(this)});
document.addEventListener("DOMContentLoaded",function(){loaded=true;settle();sweep(true,true)});
var reopen=U(P.open);put(P,"open",function open(a,b,c){
	if(arguments.length>2)return reopen(this,a,b,c);
	if(this===document&&idle()){held=null;scan=null;late=null;drawn=false;quiet(tidy)}
	var d=reopen(this);if(this===document)standard();return d;
});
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
