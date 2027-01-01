import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Config } from "../config-schema.ts";
import { appAddress } from "../conversation-address.ts";
import { openTestStore } from "../testkit.ts";
import { BASH_FILE_WORK_DESCRIPTION } from "./tools/bash.ts";
import { FETCH_BASH_PAGING } from "./tools/fetch.ts";
import { NOTE_HISTORY_DESCRIPTION } from "./tools/note.ts";
import { VISION_BASH_IMAGES } from "./tools/vision.ts";
import {
	ASK_CARD_SOURCE,
	BASH_ONLY_SOURCE,
	BOT_TOOL_SOURCE,
	HAND_SCREEN_TOOL_SOURCE,
	HAND_TOOL_SOURCE,
	HANDOVER_TOOL_SOURCE,
	SHAPE_TOOL_SOURCE,
	NOTE_HISTORY_SOURCE,
	NOTE_PROJECT_RETIREMENT_SOURCE,
	REQUEST_SECRET_TOOL_SOURCE,
	PUBLIC_LOOKUP_TOOL_SOURCE,
	declaresNoteHistory,
	frozenTools,
	frozenToolsFor,
	stampFrozenTools,
} from "./frozen-tools.ts";

const spy = (result: Readonly<Record<string, { description?: unknown } | undefined>> | null) => {
	let calls = 0;
	return { lastTurn: () => { calls++; return result; }, calls: () => calls };
};

describe("frozenTools", () => {
	test("table", () => {
		const rows = [
			{
				name: "zai without snapshot",
				engine: "zai",
				saved: null,
				last: null,
				expected: { bot: "open", requestSecret: "open", handover: true, shape: true, noteHistory: true, noteLegacy: false, askLegacy: false, fileToolsLegacy: false },
				calls: 0,
			},
			{
				name: "codex without snapshot",
				engine: "codex",
				saved: null,
				last: null,
				expected: { bot: "open", requestSecret: "open", handover: true, shape: true, noteHistory: true, noteLegacy: false, askLegacy: false, fileToolsLegacy: false },
				calls: 0,
			},
			{
				name: "zai old snapshot without saved tool wording",
				engine: "zai",
				saved: ["SOUL.md"],
				last: null,
				expected: { bot: "withheld", requestSecret: "withheld", handover: false, shape: false, noteHistory: false, noteLegacy: true, askLegacy: true, fileToolsLegacy: true },
				calls: 1,
			},
			{
				name: "openai-compatible old snapshot without saved tool wording",
				engine: "openai-compatible",
				saved: ["SOUL.md"],
				last: null,
				expected: { bot: "withheld", requestSecret: "withheld", handover: false, shape: false, noteHistory: false, noteLegacy: true, askLegacy: true, fileToolsLegacy: true },
				calls: 1,
			},
			{
				name: "codex keeps its append-compatible tools",
				engine: "codex",
				saved: ["SOUL.md"],
				last: null,
				expected: { bot: "withheld", requestSecret: "open", handover: true, shape: true, noteHistory: true, noteLegacy: false, askLegacy: false, fileToolsLegacy: false },
				calls: 0,
			},
			{
				name: "claude-code keeps its append-compatible tools",
				engine: "claude-code",
				saved: ["SOUL.md"],
				last: null,
				expected: { bot: "withheld", requestSecret: "open", handover: true, shape: true, noteHistory: true, noteLegacy: false, askLegacy: false, fileToolsLegacy: false },
				calls: 0,
			},
			{
				name: "missing engine preserves legacy declaration but not file wording",
				engine: undefined,
				saved: ["SOUL.md"],
				last: null,
				expected: { bot: "withheld", requestSecret: "withheld", handover: false, shape: false, noteHistory: false, noteLegacy: true, askLegacy: true, fileToolsLegacy: false },
				calls: 0,
			},
			{
				name: "all frozen markers",
				engine: "zai",
				saved: [BOT_TOOL_SOURCE, REQUEST_SECRET_TOOL_SOURCE, NOTE_HISTORY_SOURCE, NOTE_PROJECT_RETIREMENT_SOURCE, HANDOVER_TOOL_SOURCE, SHAPE_TOOL_SOURCE, BASH_ONLY_SOURCE, ASK_CARD_SOURCE],
				last: null,
				expected: { bot: "kept", requestSecret: "kept", handover: true, shape: true, noteHistory: true, noteLegacy: false, askLegacy: false, fileToolsLegacy: false },
				calls: 0,
			},
			{
				name: "codex bot marker",
				engine: "codex",
				saved: [BOT_TOOL_SOURCE],
				last: null,
				expected: { bot: "kept", requestSecret: "open", handover: true, shape: true, noteHistory: true, noteLegacy: false, askLegacy: false, fileToolsLegacy: false },
				calls: 0,
			},
			{
				name: "codex request-secret marker",
				engine: "codex",
				saved: [REQUEST_SECRET_TOOL_SOURCE],
				last: null,
				expected: { bot: "withheld", requestSecret: "kept", handover: true, shape: true, noteHistory: true, noteLegacy: false, askLegacy: false, fileToolsLegacy: false },
				calls: 0,
			},
		] as const;
		for (const row of rows) {
			const last = spy(row.last);
			const resolved = frozenTools({ saved: row.saved, engine: row.engine, lastTurn: last.lastTurn });
			expect({
				bot: resolved.bot,
				requestSecret: resolved.requestSecret,
				handover: resolved.handover,
				shape: resolved.shape,
				noteHistory: resolved.noteHistory,
				noteLegacy: resolved.noteLegacy,
				askLegacy: resolved.askLegacy,
				fileToolsLegacy: resolved.fileToolsLegacy,
			}, row.name).toEqual(row.expected);
			expect(last.calls(), row.name).toBe(row.calls);
		}
	});

	test("public_lookup is open with no snapshot, kept with its source, and withheld otherwise on every engine", () => {
		for (const engine of ["zai", "codex", "claude-code", undefined] as const) {
			expect(frozenTools({ saved: null, engine, lastTurn: () => null }).publicLookup, String(engine)).toBe("open");
			expect(frozenTools({ saved: [PUBLIC_LOOKUP_TOOL_SOURCE], engine, lastTurn: () => null }).publicLookup, String(engine)).toBe("kept");
			expect(frozenTools({ saved: ["SOUL.md"], engine, lastTurn: () => null }).publicLookup, String(engine)).toBe("withheld");
		}
		expect(stampFrozenTools(["public_lookup"])).toContain(PUBLIC_LOOKUP_TOOL_SOURCE);
		expect(stampFrozenTools([])).not.toContain(PUBLIC_LOOKUP_TOOL_SOURCE);
	});

	test("hand is open with no snapshot, kept with its source, appendable on codex/claude, and withheld otherwise", () => {
		for (const engine of ["zai", "openai-compatible", undefined] as const) {
			expect(frozenTools({ saved: null, engine, lastTurn: () => null }).hand, String(engine)).toBe("open");
			expect(frozenTools({ saved: [HAND_TOOL_SOURCE], engine, lastTurn: () => null }).hand, String(engine)).toBe("kept");
			expect(frozenTools({ saved: ["SOUL.md"], engine, lastTurn: () => null }).hand, String(engine)).toBe("withheld");
		}
		for (const engine of ["codex", "claude-code"] as const) {
			expect(frozenTools({ saved: ["SOUL.md"], engine, lastTurn: () => null }).hand, engine).toBe("open");
			expect(frozenTools({ saved: [HAND_TOOL_SOURCE], engine, lastTurn: () => null }).hand, engine).toBe("kept");
		}
		expect(stampFrozenTools(["hand"])).toContain(HAND_TOOL_SOURCE);
		expect(stampFrozenTools([])).not.toContain(HAND_TOOL_SOURCE);
	});

	test("hand_screen is open with no snapshot, kept with its source, appendable on codex/claude, and withheld otherwise", () => {
		for (const engine of ["zai", "openai-compatible", undefined] as const) {
			expect(frozenTools({ saved: null, engine, lastTurn: () => null }).handScreen, String(engine)).toBe("open");
			expect(frozenTools({ saved: [HAND_SCREEN_TOOL_SOURCE], engine, lastTurn: () => null }).handScreen, String(engine)).toBe("kept");
			expect(frozenTools({ saved: ["SOUL.md"], engine, lastTurn: () => null }).handScreen, String(engine)).toBe("withheld");
		}
		for (const engine of ["codex", "claude-code"] as const) {
			expect(frozenTools({ saved: ["SOUL.md"], engine, lastTurn: () => null }).handScreen, engine).toBe("open");
			expect(frozenTools({ saved: [HAND_SCREEN_TOOL_SOURCE], engine, lastTurn: () => null }).handScreen, engine).toBe("kept");
		}
		expect(stampFrozenTools(["hand_screen"])).toContain(HAND_SCREEN_TOOL_SOURCE);
		expect(stampFrozenTools(["hand"])).not.toContain(HAND_SCREEN_TOOL_SOURCE);
		expect(stampFrozenTools([])).not.toContain(HAND_SCREEN_TOOL_SOURCE);
	});

	test("file wording from the last turn suppresses legacy file tools", () => {
		for (const last of [
			{ bash: { description: `x${BASH_FILE_WORK_DESCRIPTION}` } },
			{ fetch: { description: `... ${FETCH_BASH_PAGING} ...` } },
			{ vision: { description: VISION_BASH_IMAGES } },
		]) {
			expect(frozenTools({ saved: ["SOUL.md"], engine: "zai", lastTurn: () => last }).fileToolsLegacy).toBe(false);
		}
		expect(frozenTools({
			saved: ["SOUL.md"],
			engine: "zai",
			lastTurn: () => ({ bash: { description: "old wording" }, fetch: { description: 1 } }),
		}).fileToolsLegacy).toBe(true);
	});

	test("note markers preserve the two independent note rules", () => {
		expect(frozenTools({ saved: [NOTE_HISTORY_SOURCE], engine: "zai", lastTurn: () => null }))
			.toMatchObject({ noteHistory: true, noteLegacy: true });
		expect(frozenTools({
			saved: [NOTE_HISTORY_SOURCE, NOTE_PROJECT_RETIREMENT_SOURCE],
			engine: "zai",
			lastTurn: () => null,
		})).toMatchObject({ noteHistory: true, noteLegacy: false });
	});

	test("reading only bot does not read saved turn wording", () => {
		const last = spy(null);
		expect(frozenTools({ saved: ["SOUL.md"], engine: "zai", lastTurn: last.lastTurn }).bot).toBe("withheld");
		expect(last.calls()).toBe(0);
	});

	test("one mount decides the legacy file tools once", () => {
		const last = spy(null);
		const frozen = frozenTools({ saved: ["SOUL.md"], engine: "zai", lastTurn: last.lastTurn });
		expect([frozen.fileToolsLegacy, frozen.fileToolsLegacy]).toEqual([true, true]);
		expect(last.calls()).toBe(1);
	});

	test("stamps the fixed marker order", () => {
		expect(stampFrozenTools([])).toEqual([
			"note-edit-history",
			"note-project-retirement",
			"handover-tool",
			"shape-tool",
			"bash-only-file-tools",
			"ask-card-context",
		]);
		expect(stampFrozenTools(["bash", "mailbox", "request_secret", "bot"])).toEqual([
			"bot-tool",
			"request-secret-tool",
			"mailbox-tool",
			"note-edit-history",
			"note-project-retirement",
			"handover-tool",
			"shape-tool",
			"bash-only-file-tools",
			"ask-card-context",
		]);
	});

	test("stamps round-trip through the policy", () => {
		const tools = frozenTools({ saved: stampFrozenTools(["bot"]), engine: "zai", lastTurn: () => null });
		expect({
			bot: tools.bot,
			requestSecret: tools.requestSecret,
			handover: tools.handover,
			shape: tools.shape,
			noteHistory: tools.noteHistory,
			noteLegacy: tools.noteLegacy,
			askLegacy: tools.askLegacy,
			fileToolsLegacy: tools.fileToolsLegacy,
		}).toEqual({
			bot: "kept",
			requestSecret: "withheld",
			handover: true, shape: true,
			noteHistory: true,
			noteLegacy: false,
			askLegacy: false,
			fileToolsLegacy: false,
		});
	});

	test("ask card marker clears the legacy declaration", () => {
		expect(frozenTools({ saved: ["SOUL.md"], engine: "zai", lastTurn: () => null }).askLegacy).toBe(true);
		expect(frozenTools({ saved: [ASK_CARD_SOURCE], engine: "zai", lastTurn: () => null }).askLegacy).toBe(false);
		expect(frozenTools({ saved: ["SOUL.md"], engine: "codex", lastTurn: () => null }).askLegacy).toBe(false);
		expect(frozenTools({ saved: ["SOUL.md"], engine: "claude-code", lastTurn: () => null }).askLegacy).toBe(false);
		expect(frozenTools({ saved: null, engine: "zai", lastTurn: () => null }).askLegacy).toBe(false);
	});

	test("detects the frozen note-history wording", () => {
		expect(declaresNoteHistory(undefined)).toBe(false);
		expect(declaresNoteHistory(42)).toBe(false);
		expect(declaresNoteHistory(`x${NOTE_HISTORY_DESCRIPTION}`)).toBe(true);
		expect(declaresNoteHistory(`${NOTE_HISTORY_DESCRIPTION}x`)).toBe(false);
	});

	test("reads policy through a real store", () => {
		const { store } = openTestStore("frozen-tools-");
		try {
			const conv = store.resolve(appAddress("frozen-tools"), tmpdir(), { model: "zai/test-model", thinking: "off" });
			const config = { providers: { zai: { kind: "zai" } } } as unknown as Pick<Config, "providers">;
			store.savePromptSnapshot(conv.id, "frozen", ["SOUL.md"]);
			expect(frozenToolsFor(store, conv, config)).toMatchObject({ bot: "withheld", fileToolsLegacy: true });
			store.clearPromptSnapshot(conv.id);
			expect(frozenToolsFor(store, conv, config).bot).toBe("open");
		} finally {
			store.close();
		}
	});
});
