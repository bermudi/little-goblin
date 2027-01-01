import { z } from "zod";
import { FRAME_CSP, NAVIGATION_GUARD, withoutRefresh } from "./ui/HtmlFrame.tsx";

export type ShapeValues = Record<string, unknown>;

export interface ShapeState {
	data: ShapeValues;
	saved: ShapeValues;
	images: Record<string, string>;
}

export const SHAPE_SAY_MAX_CHARS = 4000;
const SETTLED_MS = 1500;

export const SHAPE_COLORS = {
	bg: { light: "#ffffff", dark: "#151516" },
	fg: { light: "#1f1f23", dark: "#e8e8ea" },
	accent: { light: "#0a639c", dark: "#5cb8f0" },
};

const themed = (color: { light: string; dark: string }) => `light-dark(${color.light},${color.dark})`;

const STYLE = `<style>:root{color-scheme:light dark;--bg:${themed(SHAPE_COLORS.bg)};--fg:${themed(SHAPE_COLORS.fg)};--accent:${themed(SHAPE_COLORS.accent)};--muted:color-mix(in oklab,var(--fg) 72%,var(--bg));--line:color-mix(in oklab,var(--fg) 14%,transparent);--card:color-mix(in oklab,var(--fg) 6%,var(--bg))}*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:var(--bg);color:var(--fg);font-family:Inter,-apple-system,BlinkMacSystemFont,ui-sans-serif,system-ui,sans-serif;font-size:15px;line-height:1.5}a{color:var(--accent)}button,input,select,textarea{font:inherit;color:inherit}</style>`;

const inline = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

function bridge(state: ShapeState): string {
	return `<script>(function(){
var state=${inline(state)},listeners=[],told=false;
function send(message){var m={goblinShape:message};try{parent.postMessage(m,{targetOrigin:"*",includeUserActivation:true})}catch(error){parent.postMessage(m,"*")}}
function broke(error){send({type:"broke",message:String(error&&error.message||error).slice(0,300)})}
function run(fn){try{fn(goblin)}catch(error){console.error(error);broke(error)}}
function tell(){if(told)return;told=true;setTimeout(function(){told=false;listeners.forEach(run)},0)}
var goblin={
get data(){return state.data},get saved(){return state.saved},get images(){return state.images},
onChange:function(fn){listeners.push(fn);run(fn)},
save:function(patch){
var before=JSON.stringify(state.saved),next=Object.assign({},state.saved);
Object.keys(patch).forEach(function(key){if(patch[key]===null)delete next[key];else next[key]=patch[key]});
if(JSON.stringify(next)===before)return;
state={data:state.data,saved:next,images:state.images};
send({type:"save",patch:JSON.parse(JSON.stringify(patch))});tell()},
say:function(text){send({type:"say",text:String(text)})},
open:function(url){send({type:"open",url:String(url)})}
};
Object.defineProperty(window,"goblin",{value:goblin});
addEventListener("message",function(event){
if(event.source!==parent||!event.data||!event.data.goblinShapeState)return;
state=event.data.goblinShapeState;tell()});
addEventListener("error",function(event){broke(event.error||event.message)});
addEventListener("unhandledrejection",function(event){broke(event.reason)});
document.addEventListener("click",function(event){
var link=event.target instanceof Element&&event.target.closest("a[href]");
if(link&&/^https?:/i.test(link.getAttribute("href")))goblin.open(link.getAttribute("href"))},true);
addEventListener("load",function(){setTimeout(function(){send({type:"settled"})},${SETTLED_MS})});
})()</script>`;
}

export function shapeDocument(page: string, state: ShapeState): string {
	return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${FRAME_CSP}${STYLE}${bridge(state)}${NAVIGATION_GUARD}${withoutRefresh(page)}`;
}

const messageSchema = z.object({
	goblinShape: z.discriminatedUnion("type", [
		z.object({ type: z.literal("save"), patch: z.record(z.string().min(1).max(200), z.unknown()) }),
		z.object({ type: z.literal("say"), text: z.string().trim().min(1).max(SHAPE_SAY_MAX_CHARS) }),
		z.object({ type: z.literal("open"), url: z.string().max(4096) }),
		z.object({ type: z.literal("broke"), message: z.string().max(300) }),
		z.object({ type: z.literal("settled") }),
	]),
});
export type ShapeMessage = z.infer<typeof messageSchema>["goblinShape"];

export function shapeMessage(data: unknown): ShapeMessage | null {
	const parsed = messageSchema.safeParse(data);
	return parsed.success ? parsed.data.goblinShape : null;
}

export function webLink(url: string): URL | null {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
	} catch {
		return null;
	}
}

export function withPatch(saved: ShapeValues, patch: ShapeValues): ShapeValues {
	const next = new Map(Object.entries(saved));
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) next.delete(key);
		else next.set(key, value);
	}
	return Object.fromEntries(next);
}
