export const HAND_SCREEN_REASON_MAX = 200;
export const HAND_SCREEN_TYPE_MAX = 10_000;
export const HAND_SCREEN_WAIT_MAX_MS = 10_000;
export const HAND_SCREEN_PNG_MAX_SIDE = 1568;
export const HAND_SCREEN_PNG_BASE64_MAX = 12 * 1024 * 1024;

export const SCREEN_MODIFIER_NAMES = ["ctrl", "alt", "shift", "win"] as const;
export type ScreenModifierName = (typeof SCREEN_MODIFIER_NAMES)[number];

export const SCREEN_KEY_NAMES = [
	"enter",
	"tab",
	"escape",
	"space",
	"backspace",
	"delete",
	"insert",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"capslock",
	"numlock",
	"scrolllock",
	"printscreen",
	"pause",
	"apps",
	"volumeup",
	"volumedown",
	"volumemute",
	"medianext",
	"mediaprev",
	"mediastop",
	"mediaplaypause",
	"minus",
	"equal",
	"comma",
	"period",
	"slash",
	"backslash",
	"semicolon",
	"quote",
	"backtick",
	"bracketleft",
	"bracketright",
	...Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)),
	...Array.from({ length: 10 }, (_, i) => String(i)),
	...Array.from({ length: 24 }, (_, i) => `f${i + 1}`),
] as const;
export type ScreenKeyName = (typeof SCREEN_KEY_NAMES)[number];

const modifierByName = new Map<string, ScreenModifierName>(
	SCREEN_MODIFIER_NAMES.map((name) => [name, name]),
);
const keyByName = new Map<string, ScreenKeyName>(SCREEN_KEY_NAMES.map((name) => [name, name]));

export type ParsedKeyCombination =
	| { ok: true; modifiers: ScreenModifierName[]; key: ScreenKeyName; sequence: string[] }
	| { ok: false; error: string };

export function parseKeyCombination(input: string): ParsedKeyCombination {
	if (typeof input !== "string") return { ok: false, error: "key combination must be a string" };
	const parts = input.trim().toLowerCase().split("+").map((part) => part.trim());
	if (parts.length === 0 || parts[0] === "") {
		return { ok: false, error: "key combination is empty" };
	}
	if (parts.some((part) => part === "")) {
		return { ok: false, error: "key combination has an empty part" };
	}
	const modifiers: ScreenModifierName[] = [];
	for (const part of parts.slice(0, -1)) {
		const modifier = modifierByName.get(part);
		if (modifier === undefined) {
			return { ok: false, error: `unknown modifier: ${part}` };
		}
		if (modifiers.includes(modifier)) {
			return { ok: false, error: `duplicate modifier: ${part}` };
		}
		modifiers.push(modifier);
	}
	if (modifiers.length > 4) return { ok: false, error: "too many modifiers" };
	const last = parts.at(-1) ?? "";
	const key = keyByName.get(last);
	if (key === undefined) return { ok: false, error: `unknown key: ${last}` };
	return {
		ok: true,
		modifiers,
		key,
		sequence: [...modifiers, key],
	};
}

export function sanitizeScreenReason(reason: string): string {
	return reason
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, HAND_SCREEN_REASON_MAX);
}

export interface ScreenRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface ScreenSize {
	width: number;
	height: number;
}

export interface ScreenPoint {
	x: number;
	y: number;
}

export interface ScreenMonitor extends ScreenRect {
	index: number;
	primary: boolean;
}

export function scaleCaptureSize(
	sourceWidth: number,
	sourceHeight: number,
	maxSide = HAND_SCREEN_PNG_MAX_SIDE,
): { width: number; height: number; scale: number } {
	if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
		throw new Error("screen capture size must be positive");
	}
	if (!Number.isFinite(maxSide) || maxSide <= 0) throw new Error("screen capture max side must be positive");
	const longest = Math.max(sourceWidth, sourceHeight);
	const scale = longest > maxSide ? maxSide / longest : 1;
	return {
		width: Math.max(1, Math.round(sourceWidth * scale)),
		height: Math.max(1, Math.round(sourceHeight * scale)),
		scale,
	};
}

export function imagePointInBounds(point: ScreenPoint, size: ScreenSize): boolean {
	return (
		Number.isFinite(point.x) &&
		Number.isFinite(point.y) &&
		Number.isInteger(point.x) &&
		Number.isInteger(point.y) &&
		point.x >= 0 &&
		point.y >= 0 &&
		point.x < size.width &&
		point.y < size.height
	);
}

export function mapImagePointToScreen(
	point: ScreenPoint,
	image: ScreenSize,
	capture: ScreenRect,
	scale: number,
): ScreenPoint | null {
	if (!imagePointInBounds(point, image)) return null;
	if (!Number.isFinite(scale) || scale <= 0) return null;
	return {
		x: capture.left + Math.round(point.x / scale),
		y: capture.top + Math.round(point.y / scale),
	};
}

export type HandScreenState = "asking" | "active" | "paused" | "ended";

export interface HandScreenSnapshot {
	sessionId: string;
	handId: string;
	handName: string;
	conversationId: string;
	state: HandScreenState;
	reason: string;
	cause: string | null;
	toolCallId: string | null;
	createdAt: string;
}

export interface HandScreenObservation {
	observationId: string;
	png: Uint8Array;
	size: ScreenSize;
	monitors: ScreenMonitor[];
	scale: number;
}

export type HandScreenAct =
	| {
			action: "click";
			x: number;
			y: number;
			button?: "left" | "right" | "middle" | undefined;
			count?: number | undefined;
			modifiers?: ScreenModifierName[] | undefined;
	  }
	| { action: "move"; x: number; y: number }
	| {
			action: "drag";
			from_x: number;
			from_y: number;
			to_x: number;
			to_y: number;
			button?: "left" | "right" | "middle" | undefined;
			modifiers?: ScreenModifierName[] | undefined;
	  }
	| { action: "scroll"; x: number; y: number; dx: number; dy: number }
	| { action: "type"; text: string }
	| { action: "key"; keys: string }
	| { action: "wait"; ms: number };

export function actPoints(act: HandScreenAct): ScreenPoint[] {
	switch (act.action) {
		case "click":
		case "move":
		case "scroll":
			return [{ x: act.x, y: act.y }];
		case "drag":
			return [
				{ x: act.from_x, y: act.from_y },
				{ x: act.to_x, y: act.to_y },
			];
		case "type":
		case "key":
		case "wait":
			return [];
	}
}
