// Programs page (#183): a table with the schedule in words and a status that
// shows lateness, a summary strip, and a detail that replaces the list.
// happy-dom mount, fetch faked at globalThis.fetch.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppApprovalsResponse } from "../../src/http/app-wire.ts";
import type { OperatorProgramItem, OperatorProgramRun } from "../../src/http/operator-wire.ts";
import {
	executionStatus,
	ProgramsView,
	programStatus,
	reportedOutcome,
	runSummary,
	triggerWords,
} from "./ProgramsView.tsx";
import { LiveStore } from "./live.ts";
import { HookUrlReveals, revealHookUrl } from "./hookReveals.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";
import { withLive } from "./testkit.ts";

const NOW = Date.parse("2026-11-07T12:00:00Z");

function program(over: Partial<OperatorProgramItem>): OperatorProgramItem {
	return {
		id: 1,
		name: "Morning digest",
		charter: "Summarise the feed.\nSkip repeats.",
		cron: "0 7 * * *",
		maxLatenessMinutes: 30,
		hasHook: false,
		mailFilter: null,
		runMode: "chat",
		enabled: true,
		target: "dm:1",
		chatId: 1,
		threadId: null,
		createdAt: "2026-10-01T00:00:00Z",
		lastRun: "2026-11-07T07:00:00Z",
		nextRun: "2026-11-08T07:00:00Z",
		lastSkippedAt: null,
		lastSkipReason: null,
		recentRuns: [],
		...over,
	};
}

function run(over: Partial<OperatorProgramRun> = {}): OperatorProgramRun {
	return {
		id: 1,
		scheduledFor: "2026-11-07T07:00:00Z",
		startedAt: "2026-11-07T07:00:05Z",
		updatedAt: "2026-11-07T07:01:00Z",
		status: "turn_completed",
		outcome: null,
		reason: null,
		conversationId: null,
		notice: null,
		...over,
	};
}

test("status: disabled wins, a past-due next run is late, otherwise enabled", () => {
	expect(programStatus(program({ enabled: false }), NOW)).toEqual({ kind: "disabled" });
	expect(programStatus(program({ nextRun: "2026-11-07T11:46:00Z" }), NOW)).toEqual({
		kind: "late",
		minutes: 14,
	});
	// inside the scheduler's scan slack: not late yet
	expect(programStatus(program({ nextRun: "2026-11-07T11:59:00Z" }), NOW).kind).toBe("enabled");
	expect(programStatus(program({ cron: null, nextRun: null }), NOW).kind).toBe("enabled");
});

test("trigger words: cron in words, raw cron when not covered, else how it starts", () => {
	expect(triggerWords(program({}))).toBe("Daily 07:00");
	expect(triggerWords(program({ cron: "7 3 5 2 1" }))).toBe("7 3 5 2 1");
	expect(triggerWords(program({ cron: null, hasHook: true }))).toBe("Webhook");
	expect(triggerWords(program({ cron: null, mailFilter: "from:a" }))).toBe("On new mail");
	expect(triggerWords(program({ cron: null }))).toBe("Manual");
});

test("execution status separates failures, skips, interruptions, reported results and unconfirmed completion", () => {
	expect(executionStatus(run({ status: "starting" }))).toEqual({
		label: "starting",
		tone: "active",
		problem: false,
	});
	expect(executionStatus(run({ status: "submitted" }))).toEqual({
		label: "submitted",
		tone: "active",
		problem: false,
	});
	expect(executionStatus(run({ status: "submit_failed" }))).toEqual({
		label: "submit failed",
		tone: "bad",
		problem: true,
	});
	expect(executionStatus(run({ status: "skipped_late" }))).toEqual({
		label: "skipped (late)",
		tone: "warn",
		problem: true,
	});
	expect(executionStatus(run({ status: "turn_completed" }))).toEqual({
		label: "completed",
		tone: "neutral",
		problem: false,
	});
	expect(executionStatus(run({ status: "turn_failed" }))).toEqual({
		label: "turn failed",
		tone: "bad",
		problem: true,
	});
	expect(executionStatus(run({ status: "interrupted" }))).toEqual({
		label: "interrupted",
		tone: "warn",
		problem: true,
	});
	expect(reportedOutcome(run({ outcome: null }))).toBeNull();
	expect(reportedOutcome(run({ outcome: "done" }))).toEqual({
		label: "reported done",
		tone: "reported",
		problem: false,
	});
	expect(runSummary(run({ status: "turn_completed", outcome: null }))).toEqual({
		label: "unconfirmed",
		tone: "unconfirmed",
		problem: true,
	});
	expect(runSummary(run({ status: "turn_completed", outcome: "no_change" }))).toEqual({
		label: "reported no change",
		tone: "reported",
		problem: false,
	});
	expect(runSummary(run({ status: "turn_completed", outcome: "blocked" }))).toEqual({
		label: "blocked",
		tone: "warn",
		problem: true,
	});
	expect(runSummary(run({ status: "turn_completed", outcome: "needs_operator" }))).toEqual({
		label: "needs you",
		tone: "warn",
		problem: true,
	});
	expect(runSummary(run({ status: "turn_failed", outcome: "done" }))).toEqual({
		label: "turn failed",
		tone: "bad",
		problem: true,
	});
	expect(runSummary(run({ status: "submitted", outcome: "needs_operator" }))).toEqual({
		label: "needs you",
		tone: "warn",
		problem: true,
	});
	expect(runSummary(run({ status: "submitted", outcome: "done" }))).toEqual({
		label: "submitted",
		tone: "active",
		problem: false,
	});
});

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
const realFetch = globalThis.fetch;
const globals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	win = new Window({ url: "http://localhost/app" });
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	for (const [name, value] of [
		["window", win],
		["document", win.document],
		["navigator", win.navigator],
		["HTMLFieldSetElement", win.HTMLFieldSetElement],
		["HTMLInputElement", win.HTMLInputElement],
		["HTMLButtonElement", win.HTMLButtonElement],
		["HTMLSelectElement", win.HTMLSelectElement],
		["HTMLTextAreaElement", win.HTMLTextAreaElement],
		["HTMLMeterElement", win.HTMLMeterElement],
		["HTMLOutputElement", win.HTMLOutputElement],
		["HTMLProgressElement", win.HTMLProgressElement],
		["getComputedStyle", win.getComputedStyle],
		["Event", win.Event],
		["MouseEvent", win.MouseEvent],
		["KeyboardEvent", win.KeyboardEvent],
		["CustomEvent", win.CustomEvent],
		...sdkDomGlobals(win),
		["IS_REACT_ACT_ENVIRONMENT", true],
	] as const) {
		if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Reflect.set(globalThis, name, value);
	}
});

afterEach(async () => {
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

function fakeServer(
	programs: OperatorProgramItem[],
	approvals: AppApprovalsResponse,
	serverTimeZone = "America/Mexico_City",
	patches?: Array<{ id: number; body: Record<string, unknown> }>,
) {
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/programs")
				return Response.json({ programs, serverTimeZone });
			if (url.pathname === "/api/app/approvals") return Response.json(approvals);
			const match = /^\/api\/app\/programs\/(\d+)$/.exec(url.pathname);
			if (match !== null && init?.method === "PATCH") {
				const id = Number(match[1]);
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				patches?.push({ id, body });
				const current = programs.find((item) => item.id === id);
				if (current !== undefined) Object.assign(current, body);
				return Response.json({ status: "updated", message: "program updated" });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
}

test("opening a program moves the keyboard to the back link, and back returns it to the row", async () => {
	fakeServer([program({ id: 1 }), program({ id: 2, name: "Link scan" })], {
		programs: [],
		mail: [],
		bots: [],
		actions: [],
		workingActions: [], serverTimeZone: "UTC",
	});
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	await act(async () => ([...container.querySelectorAll(".dtable .dt-row")][1] as HTMLElement).click());
	expect(document.activeElement?.textContent).toBe("‹ Programs");
	await act(async () => (container.querySelector(".ops-back button") as HTMLElement).click());
	expect(document.activeElement?.querySelector(".dt-main")?.firstChild?.textContent).toBe("Link scan");
});

test("a paused program promises no next run, in the list or its detail", async () => {
	fakeServer([program({ id: 3, name: "Old invoice sweep", enabled: false, nextRun: "2000-01-02T07:00:00Z" })], {
		programs: [],
		mail: [],
		bots: [],
		actions: [],
		workingActions: [], serverTimeZone: "UTC",
	});
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	const row = container.querySelector(".dtable .dt-row") as HTMLElement;
	expect(row.querySelector('[data-label="Next run"]')?.textContent).toBe("—");
	await act(async () => row.click());
	const fact = [...container.querySelectorAll(".prog-facts > *")].find((el) => el.textContent?.startsWith("next run"));
	expect(fact?.textContent).toBe("next run—");
});

test("the list is a table; opening a row replaces it with the detail and a back link", async () => {
	fakeServer(
		[
			program({ id: 1 }),
			program({ id: 2, name: "Link scan", cron: "0 21 * * *", nextRun: "2000-01-01T00:00:00Z" }),
			program({ id: 3, name: "Old invoice sweep", enabled: false }),
		],
		{
			programs: [],
			bots: [],
			actions: [{
				id: 21,
				conversationId: "app/action",
				conversationTitle: "Action chat",
				tool: "write_file",
				args: { path: "/tmp/a", content: "x" },
				target: { kind: "file", path: "/tmp/a", sha256: null },
				origins: ["web:example.test"],
				key: null,
				state: "pending",
				createdAt: "2026-11-07T00:00:00Z",
			}],
			mail: [
				{
					id: 5,
					to: ["a@example.com"],
					cc: [],
					subject: "Hello",
					body: "Body text",
					replyToId: null,
					target: "dm:1",
					status: "pending",
					createdAt: "2026-11-07T00:00:00Z",
					expiresAt: "2026-11-08T00:00:00Z",
					decidedAt: null,
					decidedBy: null,
					sentId: null,
				},
			],
			workingActions: [], serverTimeZone: "UTC",
		},
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));

	const rows = [...container.querySelectorAll(".dtable .dt-row")];
	expect(rows.map((r) => r.querySelector(".dt-main")?.firstChild?.textContent)).toEqual([
		"Morning digest",
		"Link scan",
		"Old invoice sweep",
	]);
	expect(rows[0]?.textContent).toContain("Daily 07:00");
	expect(rows[1]?.querySelector(".pill.warn")?.textContent).toMatch(/^late \d+ min$/);
	expect(rows[2]?.querySelector(".pill")?.textContent).toBe("disabled");
	// the mail approval still renders with its Send button
	expect(container.textContent).toContain("Mail draft #5");
	const tiles = [...container.querySelectorAll(".sumtile")].map((t) => t.textContent);
	expect(tiles).toEqual(["2awaiting approval", "2/3enabled", "1late", "0run problems"]);

	await act(async () => (rows[0] as HTMLElement).click());
	expect(container.querySelector(".dtable")).toBeNull();
	expect(container.querySelector(".prog-charter")?.textContent).toBe(
		"Summarise the feed.\nSkip repeats.",
	);
	const back = [...container.querySelectorAll("button")].find(
		(b) => b.textContent === "‹ Programs",
	);
	expect(back).toBeDefined();
	await act(async () => (back as HTMLElement).click());
	expect(container.querySelector(".dtable")).not.toBeNull();
});

test("schedule and run times share the server's zone (#187)", async () => {
	// A cron at 07:00 server time with the server on UTC: the words, the zone
	// label and the run columns must all say the same clock — before the fix
	// the runs rendered in the browser's zone and disagreed by hours.
	fakeServer([program({})], { programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" }, "UTC");
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));

	const row = container.querySelector(".dtable .dt-row");
	expect(row?.textContent).toContain("Daily 07:00 UTC");
	expect(row?.querySelector('[data-label="Next run"]')?.textContent).toContain("07:00");
	expect(row?.querySelector('[data-label="Last trigger"]')?.textContent).toContain("07:00");
});

test("the list highlights problem runs and keeps reported results distinct from unconfirmed completion", async () => {
	fakeServer(
		[
			program({
				id: 1,
				name: "Done digest",
				recentRuns: [run({ id: 11, outcome: "done", reason: "sent the digest" })],
			}),
			program({
				id: 2,
				name: "Failed sweep",
				recentRuns: [run({ id: 12, status: "turn_failed" })],
			}),
			program({
				id: 3,
				name: "Needs key",
				recentRuns: [run({ id: 13, outcome: "needs_operator", reason: "needs a login" })],
			}),
			program({
				id: 4,
				name: "Quiet run",
				recentRuns: [run({ id: 14 })],
			}),
			program({ id: 5, name: "No runs", recentRuns: [] }),
		],
		{ programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" },
		"UTC",
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));

	const rows = [...container.querySelectorAll(".dtable .dt-row")];
	expect(rows.map((row) => row.querySelector(".dt-main")?.firstChild?.textContent)).toEqual([
		"Done digest",
		"Failed sweep",
		"Needs key",
		"Quiet run",
		"No runs",
	]);
	expect(rows[0]?.querySelector('[data-label="Latest execution"] .pill')?.textContent).toBe(
		"reported done",
	);
	expect(rows[0]?.classList.contains("run-bad")).toBe(false);
	expect(rows[0]?.classList.contains("run-warn")).toBe(false);
	expect(rows[1]?.querySelector('[data-label="Latest execution"] .pill')?.textContent).toBe(
		"turn failed",
	);
	expect(rows[1]?.classList.contains("run-bad")).toBe(true);
	expect(rows[2]?.querySelector('[data-label="Latest execution"] .pill')?.textContent).toBe(
		"needs you",
	);
	expect(rows[2]?.classList.contains("run-warn")).toBe(true);
	expect(rows[3]?.querySelector('[data-label="Latest execution"] .pill')?.textContent).toBe(
		"unconfirmed",
	);
	expect(rows[3]?.classList.contains("run-warn")).toBe(false);
	expect(rows[4]?.querySelector('[data-label="Latest execution"]')?.textContent).toBe("—");
	const tiles = [...container.querySelectorAll(".sumtile")].map((t) => t.textContent);
	expect(tiles).toEqual(["0awaiting approval", "5/5enabled", "0late", "3run problems"]);
	expect(container.querySelector(".sumtile.bad")).not.toBeNull();
});

test("the detail shows the latest five executions with reported results, failures and unconfirmed completion", async () => {
	fakeServer(
		[
			program({
				recentRuns: [
					run({
						id: 26,
						scheduledFor: "2026-11-07T11:00:00Z",
						startedAt: "2026-11-07T11:00:05Z",
						updatedAt: "2026-11-07T11:00:10Z",
						status: "turn_failed",
					}),
					run({
						id: 25,
						scheduledFor: "2026-11-07T10:00:00Z",
						status: "turn_completed",
						outcome: "needs_operator",
						reason: "needs a login",
					}),
					run({
						id: 24,
						scheduledFor: "2026-11-07T09:00:00Z",
						status: "turn_completed",
						outcome: null,
					}),
					run({
						id: 23,
						scheduledFor: "2026-11-07T08:00:00Z",
						status: "turn_completed",
						outcome: "done",
						reason: "sent the digest",
					}),
					run({
						id: 22,
						scheduledFor: "2026-11-07T07:00:00Z",
						status: "skipped_late",
					}),
					run({
						id: 21,
						scheduledFor: "2026-11-07T06:00:00Z",
						status: "interrupted",
					}),
				],
			}),
		],
		{ programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" },
		"UTC",
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());

	expect(container.textContent).toContain("Recent executions");
	expect(container.textContent).toContain("what Goblin reported");
	expect(container.textContent?.toLowerCase()).not.toContain("success");
	const items = [...container.querySelectorAll(".prog-run")];
	expect(items).toHaveLength(5);
	expect(items.map((item) => item.querySelector("time")?.getAttribute("datetime"))).toEqual([
		"2026-11-07T11:00:00Z",
		"2026-11-07T10:00:00Z",
		"2026-11-07T09:00:00Z",
		"2026-11-07T08:00:00Z",
		"2026-11-07T07:00:00Z",
	]);
	expect(items[0]?.querySelector(".pill")?.textContent).toBe("turn failed");
	expect(items[0]?.textContent).toContain("The turn failed before completion.");
	expect(items[1]?.querySelector(".pill")?.textContent).toBe("completed");
	expect(items[1]?.querySelector(".prog-run-reported")?.textContent).toContain(
		"Goblin reported needs operator",
	);
	expect(items[1]?.textContent).toContain("needs a login");
	expect(items[1]?.querySelector(".prog-run-reported.warn")).not.toBeNull();
	expect(items[2]?.querySelector(".pill")?.textContent).toBe("completed");
	expect(items[2]?.textContent).toContain(
		"Goblin finished the turn without reporting a result.",
	);
	expect(items[2]?.querySelector(".prog-run-reported")).toBeNull();
	expect(items[3]?.querySelector(".prog-run-reported")?.textContent).toContain("Goblin reported done");
	expect(items[3]?.textContent).toContain("sent the digest");
	expect(items[4]?.querySelector(".pill")?.textContent).toBe("skipped (late)");
	expect(items[4]?.textContent).toContain("beyond the lateness grace");
	expect(container.textContent).not.toContain("Interrupted before completion.");
});

test("a skipped occurrence shows its stamp in the detail view", async () => {
	fakeServer(
		[
			program({
				lastSkippedAt: "2026-11-07T09:30:00Z",
				lastSkipReason: "beyond lateness grace",
			}),
		],
		{ programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" },
		"UTC",
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	await act(
		async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click(),
	);
	expect(container.textContent).toContain("last skip");
	expect(container.textContent).toContain("beyond lateness grace");
});

test("the detail shows the run mode and links each run to its chat", async () => {
	const opened: string[] = [];
	fakeServer(
		[
			program({
				id: 1,
				name: "Fresh check",
				runMode: "fresh",
				recentRuns: [run({ id: 31, conversationId: "app/run-chat" })],
			}),
			program({ id: 2, name: "Reminder", runMode: "chat", recentRuns: [run({ id: 32 })] }),
		],
		{ programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" },
		"UTC",
	);
	root = createRoot(container);
	await act(async () =>
		root?.render(
			withLive(
				<ProgramsView
					token={null}
					now={NOW}
					onOpenConversation={(id) => opened.push(id)}
				/>,
			),
		),
	);
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	const facts = () =>
		[...container.querySelectorAll(".prog-facts .kv")].map((kv) => [
			kv.querySelector(".kv-k")?.textContent,
			kv.querySelector(".kv-v")?.textContent,
		]);
	expect(facts()).toContainEqual(["Runs in", "a fresh chat each time"]);
	const link = container.querySelector(".prog-run-chat");
	expect(link?.textContent).toBe("Open run chat");
	expect(link?.getAttribute("href")).toBe("/app/c/run-chat");
	const clickEvent = new win.MouseEvent("click", { bubbles: true, cancelable: true });
	await act(async () => link?.dispatchEvent(clickEvent as unknown as Event));
	expect(clickEvent.defaultPrevented).toBe(true);
	expect(opened).toEqual(["app/run-chat"]);

	await act(async () => (container.querySelector(".ops-back button") as HTMLElement).click());
	const rows = [...container.querySelectorAll(".dtable .dt-row")];
	await act(async () => (rows[1] as HTMLElement).click());
	expect(facts()).toContainEqual(["Runs in", "this chat"]);
	expect(container.querySelector(".prog-run-chat")).toBeNull();
});

test("the editor switches an app program's run mode and hides the choice for Telegram", async () => {
	const patches: Array<{ id: number; body: Record<string, unknown> }> = [];
	fakeServer(
		[
			program({ id: 1, name: "Fresh check", target: "app/chat-01", runMode: "fresh" }),
			program({ id: 2, name: "DM reminder", target: "dm:1", runMode: "chat" }),
		],
		{ programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" },
		"UTC",
		patches,
	);
	const waitFor = async (pred: () => boolean, label: string) => {
		for (let i = 0; i < 100; i++) {
			if (pred()) return;
			await act(async () => {
				await new Promise((r) => setTimeout(r, 10));
			});
		}
		throw new Error(`timed out waiting for ${label}`);
	};
	const facts = () =>
		[...container.querySelectorAll(".prog-facts .kv")].map((kv) => [
			kv.querySelector(".kv-k")?.textContent,
			kv.querySelector(".kv-v")?.textContent,
		]);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	const edit = [...container.querySelectorAll("button")].find((b) => b.textContent === "Edit");
	await act(async () => (edit as HTMLElement).click());
	const editor = container.querySelector(".program-editor");
	expect(editor?.textContent).toContain("Runs in");
	const items = () => [...(editor?.querySelectorAll('[data-slot="segmented-control-item"]') ?? [])];
	expect(items().map((item) => item.textContent)).toEqual(["Fresh chat each run", "This chat"]);
	expect(items()[0]?.getAttribute("aria-checked")).toBe("true");
	expect(items()[1]?.getAttribute("aria-checked")).toBe("false");
	await act(async () => (items()[1] as HTMLElement).click());
	expect(items()[0]?.getAttribute("aria-checked")).toBe("false");
	expect(items()[1]?.getAttribute("aria-checked")).toBe("true");
	const save = [...(editor?.querySelectorAll("button") ?? [])].find(
		(b) => b.textContent === "Save changes",
	);
	await act(async () => (save as HTMLElement).click());
	await waitFor(() => patches.length === 1, "run mode patch");
	expect(patches[0]).toMatchObject({ id: 1, body: { runMode: "chat" } });
	await waitFor(
		() => facts().some(([k, v]) => k === "Runs in" && v === "this chat"),
		"refreshed detail",
	);

	await act(async () => (container.querySelector(".ops-back button") as HTMLElement).click());
	const rows = [...container.querySelectorAll(".dtable .dt-row")];
	await act(async () => (rows[1] as HTMLElement).click());
	const dmEdit = [...container.querySelectorAll("button")].find((b) => b.textContent === "Edit");
	await act(async () => (dmEdit as HTMLElement).click());
	const dmEditor = container.querySelector(".program-editor");
	expect(dmEditor).not.toBeNull();
	expect(dmEditor?.textContent).not.toContain("Runs in");
	expect(dmEditor?.querySelector('[data-slot="segmented-control"]')).toBeNull();
});

test("a program and its proposal name the chat instead of showing its ID", async () => {
	fakeServer(
		[program({ id: 1, name: "Morning briefing", target: "app/boiler" })],
		{
			programs: [{
				id: 7, kind: "create", target: "app/boiler", targetId: null, state: "pending", changes: null,
				candidate: {
					name: "Price watch", charter: "Watch the price.", cron: "0 9 * * *",
					maxLatenessMinutes: null, hook: false, mailFilter: null, runMode: "fresh",
				},
				createdAt: "2026-11-07T10:00:00Z", decidedAt: null, decidedBy: null, activatedId: null,
			}],
			bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC",
		},
		"UTC",
	);
	const served = globalThis.fetch;
	const chat = { id: "app/boiler", title: "Boiler service", preview: "", busy: false };
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) =>
			String(input).endsWith("/api/app/conversations")
				? Response.json({ conversations: [chat], rolling: { chain: [] }, bots: [] })
				: served(input, init),
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	for (let i = 0; i < 100 && !container.textContent?.includes("Chat: Boiler service"); i++)
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	expect(container.textContent).toContain("Chat: Boiler service");
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	expect(container.querySelector(".prog-facts")?.textContent).toContain("chatBoiler service");
	expect(container.textContent).not.toContain("app/boiler");
});

test("a failed load offers Try again, and a failed refresh keeps the table", async () => {
	fakeServer([program({ id: 1 })], { programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" }, "UTC");
	const served = globalThis.fetch;
	let down = true;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) =>
			down && String(input).endsWith("/api/app/programs")
				? Response.json({ error: "database busy" }, { status: 500 })
				: served(input, init),
		{ preconnect: realFetch.preconnect },
	);
	const retry = async () => {
		const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again");
		expect(button).toBeDefined();
		await act(async () => (button as HTMLElement).click());
		for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
	};
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />, store)));
	for (let i = 0; i < 100 && !container.textContent?.includes("Couldn't load programs."); i++)
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	expect(container.textContent).toContain("Couldn't load programs.");
	down = false;
	await retry();
	expect(container.querySelector(".dtable .dt-row")).not.toBeNull();
	expect(container.textContent).not.toContain("Couldn't load programs.");
	down = true;
	await act(async () => store.refresh("programs"));
	expect(container.textContent).toContain("Couldn't load programs.");
	expect(container.querySelector(".dtable .dt-row")).not.toBeNull();
});

test("disabling a hook or deleting its program retires the URL still on offer, and only that program's", async () => {
	const programs = [
		program({ id: 1, name: "Hooked", hasHook: true }),
		program({ id: 2, name: "Kept", hasHook: true }),
	];
	fakeServer(programs, { programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" }, "UTC");
	const base = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/programs/1/hook" && init?.method === "POST") {
				programs[0]!.hasHook = false;
				return Response.json({
					status: "updated",
					message: "hook disabled",
					program: { ...programs[0]!, hasHook: false },
				});
			}
			if (url.pathname === "/api/app/programs/2" && init?.method === "DELETE") {
				programs.splice(1, 1);
				return Response.json({ status: "deleted", message: "program #2 deleted" });
			}
			return base(input, init);
		},
		{ preconnect: realFetch.preconnect },
	);
	const waitFor = async (pred: () => boolean, label: string) => {
		for (let i = 0; i < 100; i++) {
			if (pred()) return;
			await act(async () => {
				await new Promise((r) => setTimeout(r, 10));
			});
		}
		throw new Error(`timed out waiting for ${label}`);
	};
	const offered = () => [...container.querySelectorAll(".secret-reveal pre")].map((el) => el.textContent);
	const button = (label: string) =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLElement;
	root = createRoot(container);
	await act(async () =>
		root?.render(withLive(<><ProgramsView token={null} now={NOW} /><HookUrlReveals /></>)),
	);
	await act(async () => {
		revealHookUrl({ url: "https://goblin.example/hooks/one", name: "Hooked", programId: 1 });
		revealHookUrl({ url: "https://goblin.example/hooks/two", name: "Kept", programId: 2 });
	});
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	await act(async () => button("Disable hook").click());
	await waitFor(() => offered().length === 1, "first URL retired");
	expect(offered()).toEqual(["https://goblin.example/hooks/two"]);
	await act(async () => button("‹ Programs").click());
	await act(async () => (container.querySelectorAll(".dtable .dt-row")[1] as HTMLElement).click());
	await act(async () => button("Delete").click());
	await act(async () => (container.querySelector(".confirm-ok") as HTMLElement).click());
	await waitFor(() => offered().length === 0, "second URL retired");
});

test("saving an edit sends only what you changed, over the program as it is now", async () => {
	const patches: Array<{ id: number; body: Record<string, unknown> }> = [];
	const items = [program({ id: 1, name: "Sweep", charter: "first instructions", target: "app/chat-01" })];
	fakeServer(items, { programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" }, "UTC", patches);
	const store = new LiveStore(null);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />, store)));
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	items[0] = { ...items[0]!, charter: "approved instructions" };
	await act(async () => store.refresh("programs"));
	const button = (label: string) =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLElement;
	await act(async () => button("Edit").click());
	const area = container.querySelector(".program-editor textarea") as HTMLTextAreaElement;
	expect(area.value).toBe("approved instructions");
	items[0] = { ...items[0]!, charter: "changed while the editor was open" };
	await act(async () => store.refresh("programs"));
	const name = container.querySelector(".program-editor input") as HTMLInputElement;
	await act(async () => {
		name.focus();
		Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(name, "Renamed");
		name.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		name.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "d" }) as unknown as Event);
	});
	await act(async () => button("Save changes").click());
	expect(patches).toEqual([{ id: 1, body: { name: "Renamed" } }]);
});

test("a refused save does not leave the last save's success beside its error", async () => {
	const items = [program({ id: 1, name: "Sweep", target: "app/chat-01" })];
	fakeServer(items, { programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" }, "UTC");
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />, new LiveStore(null))));
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	const button = (label: string) =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLElement;
	await act(async () => button("Edit").click());
	await act(async () => button("Save changes").click());
	expect(container.querySelector(".approval-result")?.textContent).toBe("program updated");
	const lateness = [...container.querySelectorAll("label")]
		.find((label) => label.textContent?.startsWith("Max lateness"))!
		.querySelector("input")!;
	await act(async () => {
		lateness.focus();
		Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(lateness, "soon");
		lateness.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		lateness.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "n" }) as unknown as Event);
	});
	await act(async () => button("Save changes").click());
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("positive whole number");
	expect(container.querySelector(".approval-result")).toBeNull();
});

const none: AppApprovalsResponse = { programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" };
const buttonNamed = (label: string) =>
	[...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement;
const editorField = (label: string) =>
	[...container.querySelectorAll(".program-editor label")]
		.find((el) => el.textContent?.startsWith(label))!
		.querySelector("input, textarea") as HTMLInputElement;
const typeField = async (label: string, value: string) => {
	const field = editorField(label);
	await act(async () => {
		field.focus();
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
		field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		field.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "n" }) as unknown as Event);
	});
};
const openFirst = async (store: LiveStore) => {
	root = createRoot(container);
	await act(async () => root?.render(withLive(<><ProgramsView token={null} now={NOW} /><HookUrlReveals /></>, store)));
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
};

test("the editor sends a trimmed name, clears a blanked schedule, and does not send a saved change again", async () => {
	const patches: Array<{ id: number; body: Record<string, unknown> }> = [];
	fakeServer([program({ name: "Sweep", target: "app/chat-01" })], none, "UTC", patches);
	await openFirst(new LiveStore(null));
	await act(async () => buttonNamed("Edit").click());
	await typeField("Max lateness", "0");
	await act(async () => buttonNamed("Save changes").click());
	expect(patches).toEqual([]);
	await typeField("Max lateness", "30");
	await typeField("Name", "  Nightly  ");
	await typeField("Cron", "   ");
	await act(async () => buttonNamed("Save changes").click());
	await act(async () => buttonNamed("Save changes").click());
	expect(patches.map((patch) => patch.body)).toEqual([{ name: "Nightly", cron: null }, {}]);
});

test("a blank name or blank instructions are said plainly and sent nowhere", async () => {
	const patches: Array<{ id: number; body: Record<string, unknown> }> = [];
	fakeServer([program({ name: "Sweep", target: "app/chat-01" })], none, "UTC", patches);
	await openFirst(new LiveStore(null));
	await act(async () => buttonNamed("Edit").click());
	await typeField("Name", "  ");
	await act(async () => buttonNamed("Save changes").click());
	expect(container.querySelector('[role="alert"]')?.textContent).toBe("the program needs a name");
	await typeField("Name", "Sweep");
	await typeField("Instructions", " \n ");
	await act(async () => buttonNamed("Save changes").click());
	expect(container.querySelector('[role="alert"]')?.textContent).toBe("the program needs instructions");
	expect(patches).toEqual([]);
});

test("reopening the editor shows the program as it is, not what was typed before", async () => {
	fakeServer([program({ name: "Sweep" })], none, "UTC");
	await openFirst(new LiveStore(null));
	await act(async () => buttonNamed("Edit").click());
	await typeField("Name", "half typed");
	await act(async () => buttonNamed("Close editor").click());
	await act(async () => buttonNamed("Edit").click());
	expect(editorField("Name").value).toBe("Sweep");
});

test("an action shows that it is working, then its refusal, its new hook URL, or the list it left", async () => {
	const items = [program({ name: "Sweep" })];
	fakeServer(items, none, "UTC");
	const served = globalThis.fetch;
	let release = () => {};
	const held = new Promise<void>((resolve) => { release = resolve; });
	let answers = 0;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.endsWith("/toggle")) {
				await held;
				return Response.json({ error: "the scheduler is busy" }, { status: 500 });
			}
			if (url.endsWith("/hook")) {
				answers++;
				return Response.json({ status: "updated", message: "hook ready", hookUrl: "https://goblin.example/hooks/new" });
			}
			if (init?.method === "DELETE") return Response.json({ status: "deleted", message: "gone" });
			return served(input, init);
		},
		{ preconnect: realFetch.preconnect },
	);
	await openFirst(new LiveStore(null));
	await act(async () => buttonNamed("Disable").click());
	expect(buttonNamed("Disable").disabled).toBe(true);
	expect(buttonNamed("Delete").disabled).toBe(true);
	await act(async () => release());
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("the scheduler is busy");
	expect(buttonNamed("Disable").disabled).toBe(false);
	await act(async () => buttonNamed("Enable hook").click());
	expect(answers).toBe(1);
	expect(document.body.textContent).toContain("https://goblin.example/hooks/new");
	await act(async () => buttonNamed("Delete").click());
	await act(async () => (container.querySelector(".confirm-ok") as HTMLElement).click());
	expect(container.querySelector(".dtable")).not.toBeNull();
});

test("a detail that could not be refreshed says so", async () => {
	fakeServer([program({ name: "Sweep" })], none, "UTC");
	const store = new LiveStore(null);
	await openFirst(store);
	globalThis.fetch = (async () => Response.json({ error: "programs offline" }, { status: 500 })) as unknown as typeof fetch;
	await act(async () => store.refresh("programs"));
	expect(container.textContent).toContain("Programs offline");
	expect(container.querySelector(".prog-title")).not.toBeNull();
});

test("a run chat opens in place on a plain click and is left to the browser on a modified one", async () => {
	fakeServer([program({ name: "Sweep", recentRuns: [run({ conversationId: "app/run-1" })] })], none, "UTC");
	const opened: string[] = [];
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} onOpenConversation={(id) => opened.push(id)} />, new LiveStore(null))));
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	const link = container.querySelector(".prog-run-chat")!;
	const press = (init: Record<string, unknown>) => {
		const event = new win.MouseEvent("click", { bubbles: true, cancelable: true, ...init });
		link.dispatchEvent(event as unknown as Event);
		return event.defaultPrevented;
	};
	expect(press({ ctrlKey: true })).toBe(false);
	expect(opened).toEqual([]);
	await act(async () => {
		expect(press({})).toBe(true);
	});
	expect(opened).toEqual(["app/run-1"]);
});

test("a second save after a change that waits for approval asks for it again", async () => {
	const patches: Array<Record<string, unknown>> = [];
	const items = [program({ id: 1, name: "Sweep", charter: "first instructions", target: "app/chat-01" })];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
			if (url.pathname === "/api/app/programs") return Response.json({ programs: items, workingActions: [], serverTimeZone: "UTC" });
			if (url.pathname === "/api/app/approvals")
				return Response.json({ programs: [], bots: [], mail: [], actions: [], workingActions: [], serverTimeZone: "UTC" });
			if (init?.method === "PATCH") {
				patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return Response.json({ status: "proposal", message: "proposal #4 is pending approval", proposalId: 4 });
			}
			throw new Error(`unexpected request: ${url.pathname}`);
		},
		{ preconnect: realFetch.preconnect },
	);
	root = createRoot(container);
	await act(async () => root?.render(withLive(<ProgramsView token={null} now={NOW} />)));
	await act(async () => (container.querySelector(".dtable .dt-row") as HTMLElement).click());
	const button = (label: string) =>
		[...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLElement;
	await act(async () => button("Edit").click());
	const area = container.querySelector(".program-editor textarea") as HTMLTextAreaElement;
	await act(async () => {
		area.focus();
		Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(area, "new instructions");
		area.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		area.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "s" }) as unknown as Event);
	});
	await act(async () => button("Save changes").click());
	await act(async () => button("Save changes").click());
	expect(patches).toEqual([{ charter: "new instructions" }, { charter: "new instructions" }]);
});
