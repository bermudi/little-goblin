import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { ConfirmRequest } from "./confirm.tsx";
import { useLeaveAsk } from "./leaveAsk.ts";
import type { LeaveAnswer } from "./leaveAsk.ts";

const names = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
let root: Root | null = null;

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	for (const [i, name] of names.entries()) {
		const descriptor = before[i];
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
});

test("a second leave question takes over: the first one releases nothing while the sheet is still up", async () => {
	const win = new Window();
	for (const [name, value] of [["window", win], ["document", win.document], ["IS_REACT_ACT_ENVIRONMENT", true]] as const)
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	const pending: ((ok: boolean) => void)[] = [];
	const ask = (_request: ConfirmRequest) => {
		pending.at(-1)?.(false);
		return new Promise<boolean>((resolve) => pending.push(resolve));
	};
	let leave: ReturnType<typeof useLeaveAsk> | undefined;
	function Probe() {
		leave = useLeaveAsk(ask);
		return null;
	}
	root = createRoot(document.createElement("div"));
	await act(async () => root?.render(<Probe />));
	const heard: LeaveAnswer[] = [];
	const answer = (a: LeaveAnswer) => void heard.push(a);
	const first = leave?.("Discard the draft?", answer);
	const second = leave?.("Discard the draft?", answer);
	expect(await first).toBeNull();
	expect(heard).toEqual(["asking", "asking"]);
	pending.at(-1)?.(true);
	expect(await second).toBe(true);
	expect(heard).toEqual(["asking", "asking", "discard"]);
});
