import { expect, test } from "bun:test";
import type { AppAttentionItem, AppConversationList } from "../../src/http/app-wire.ts";
import { buildHome, type HomeInput } from "./homeList.ts";

type Conv = AppConversationList["conversations"][number];

const time = (day: number) => `2026-01-${String(day).padStart(2, "0")}T00:00:00Z`;
const conv = (id: string, fields: Partial<Conv> = {}): Conv => ({
	id: `app/${id}`,
	title: id,
	createdAt: time(1),
	updatedAt: time(1),
	preview: `${id} reply`,
	archivedAt: null,
	pinnedAt: null,
	projectId: null,
	parentId: null,
	newReply: null,
	busy: false,
	...fields,
});
const base = (conversations: Conv[], extra: Partial<HomeInput> = {}): HomeInput => ({
	conversations,
	chain: [],
	attention: [],
	delegations: [],
	open: null,
	seen: null,
	sideChatsOpen: false,
	...extra,
});
const item = (
	conversationId: string | null,
	title: string,
	kind: AppAttentionItem["kind"] = "program-approval",
	createdAt: string | null = time(2),
): AppAttentionItem => ({
	id: `${title}:${conversationId}`,
	kind,
	title,
	detail: `${title} detail`,
	createdAt,
	conversationId,
	target: { kind: "page", page: "programs" },
});
const chatRows = (input: HomeInput) => buildHome(input, null).list;

test("T1: sections stay ordered, pinned chats lead, archived chats stay out", () => {
	const list = chatRows(base([
		conv("server-first"),
		conv("pinned", { pinnedAt: time(1) }),
		conv("archived", { archivedAt: time(2) }),
		conv("server-last"),
	]));

	expect(list.active).toEqual([]);
	expect(list.side.map((row) => row.id)).toEqual([
		"app/pinned",
		"app/server-first",
		"app/server-last",
	]);
	expect(list.side[1]?.conv.id).toBe("app/server-first");
});

test("ask attention marks a chat or its owning roll, while ui choices do not mark it", () => {
	const ask = { ...item("app/chat", "Asks: q", "ask"), detail: "Waiting for your answer", target: { kind: "conversation" as const, conversationId: "app/chat" } };
	const chat = chatRows(base([conv("chat")], { attention: [ask] }));
	expect(chat.side.find((row) => row.id === "app/chat")).toMatchObject({ mark: "needs", line: "Asks: q" });
	const oldRoll = conv("roll-old");
	const newRoll = conv("roll-new");
	const rolledAsk = { ...ask, conversationId: oldRoll.id, target: { kind: "conversation" as const, conversationId: oldRoll.id } };
	const roll = chatRows(base([], { chain: [newRoll, oldRoll], attention: [rolledAsk] }));
	expect(roll.rolling).toMatchObject({ mark: "needs", line: "Asks: q", target: oldRoll.id });
	const uiOnly = chatRows(base([conv("ui", { newReply: null })]));
	expect(uiOnly.side.find((row) => row.id === "app/ui")?.mark).toBeNull();
});

test("a pending private key request has the needs-you rank on the owning chat", () => {
	const chat = conv("waiting-for-key", { busy: true, newReply: 1 });
	const newer = conv("new-reply", { newReply: 2, updatedAt: time(9) });
	const request = {
		...item(chat.id, "API key: Weather service", "task-secret"),
		target: { kind: "conversation" as const, conversationId: chat.id },
	};
	const input = base([newer, chat], { attention: [request], sideChatsOpen: true });
	const list = chatRows(input);
	expect(list.side.map((row) => row.mark)).toEqual(["needs", "new"]);
	expect(list.side[0]).toMatchObject({ id: chat.id, line: request.title, place: { rank: 0 } });
	expect(list.active).toEqual([]);
	expect(chatRows({ ...input, attention: [] }).side.map((row) => row.mark)).toEqual(["new", "working"]);

	const roll = chatRows(base([], { chain: [newer, chat], attention: [request] }));
	expect(roll.rolling).toMatchObject({ mark: "needs", target: chat.id, line: request.title });
	const loose = chatRows(base([], { attention: [request] }));
	expect(loose.active[0]).toMatchObject({ mark: "needs", item: request, place: { rank: 0 } });
});

test.each(["browser-signin", "action-approval"] as const)("a pending %s item marks the owning chat needs you", (kind) => {
	const chat = conv("waiting", { busy: true });
	const waiting = { ...item(chat.id, "Waiting on you", kind), target: { kind: "conversation" as const, conversationId: chat.id } };
	const list = chatRows(base([chat], { attention: [waiting], sideChatsOpen: true }));
	expect(list.side[0]).toMatchObject({ id: chat.id, mark: "needs", line: waiting.title, place: { rank: 0 } });
	const roll = chatRows(base([], { chain: [chat], attention: [waiting] }));
	expect(roll.rolling).toMatchObject({ mark: "needs", target: chat.id });
});

test("T2: side chats sort by needs, new, working, then newest within each mark", () => {
	const list = chatRows(base([
		conv("work-old", { busy: true, updatedAt: time(2) }),
		conv("new-old", { newReply: 4, updatedAt: time(2) }),
		conv("need-old", { updatedAt: time(2) }),
		conv("work-new", { busy: true, updatedAt: time(9) }),
		conv("new-new", { newReply: 5, updatedAt: time(9) }),
		conv("need-new", { updatedAt: time(9) }),
	], {
		attention: [item("app/need-old", "old need"), item("app/need-new", "new need")],
	}));

	expect(list.side.map((row) => row.id)).toEqual([
		"app/need-new",
		"app/need-old",
		"app/new-new",
		"app/new-old",
		"app/work-new",
		"app/work-old",
	]);
});

test("T3: a side chat stays a side chat with or without a mark", () => {
	const active = chatRows(base([conv("one", { newReply: 1 })]));
	const chats = chatRows(base([conv("one")]));

	expect(active.active).toEqual([]);
	expect(chats.active).toEqual([]);
	expect(chats.side.map((row) => row.id)).toEqual(["app/one"]);
});

test("T4: a pinned side chat appears once, marked or not, and never in Active", () => {
	const marked = chatRows(base([conv("one", { pinnedAt: time(1), newReply: 3 })]));
	const clear = chatRows(base([conv("one", { pinnedAt: time(1) })]));

	expect(marked.active).toEqual([]);
	expect(marked.side.map((row) => row.id)).toEqual(["app/one"]);
	expect(clear.side.map((row) => row.id)).toEqual(["app/one"]);
});

test("T6: needs wins over busy and new, stays open, and uses the newest item title", () => {
	const list = chatRows(base([conv("one", { busy: true, newReply: 5 })], {
		open: "app/one",
		seen: "app/one",
		attention: [
			item("app/one", "Older", "program-approval", time(1)),
			item("app/one", "Newest", "delegation-input", time(7)),
		],
	}));
	const row = list.side[0];

	expect(row?.kind).toBe("chat");
	expect(row?.mark).toBe("needs");
	expect(row?.line).toBe("Newest");
});

test("T7: null, unknown, archived, and delegation questions are loose; memory items are not", () => {
	const list = chatRows(base([
		conv("archived", { archivedAt: time(8) }),
	], {
		attention: [
			item(null, "No chat"),
			item("app/unknown", "Unknown chat"),
			item("app/archived", "Archived chat"),
			item(null, "Delegation question", "delegation-input"),
			item(null, "Blocked memory", "memory-blocked"),
			item(null, "Memory outage", "memory-outage"),
			item(null, "Memory recall", "memory-recall"),
		],
	}));

	expect(list.active.map((row) => row.kind)).toEqual(["loose", "loose", "loose", "loose"]);
	expect(list.active.map((row) => row.kind === "loose" ? row.item.title : "")).toEqual([
		"No chat",
		"Unknown chat",
		"Archived chat",
		"Delegation question",
	]);
});

test("T8: own work, descendant work, delegation states, and reply precedence are correct", () => {
	const chats = [
		conv("own", { busy: true }),
		conv("kid-root"),
		conv("kid", { parentId: "app/kid-root", busy: true }),
		conv("grand-root"),
		conv("grand", { parentId: "app/grand-root" }),
		conv("grandkid", { parentId: "app/grand", busy: true }),
		conv("delegated"),
		conv("delegated-kid-root"),
		conv("delegated-kid", { parentId: "app/delegated-kid-root" }),
		conv("settled"),
		conv("needs-input"),
		conv("new-over-kid", { newReply: 7 }),
		conv("working-over-new", { busy: true, newReply: 8 }),
	];
	const list = chatRows(base(chats, {
		delegations: [
			{ appConversation: "app/delegated", status: "running" },
			{ appConversation: "app/delegated-kid", status: "starting" },
			{ appConversation: "app/settled", status: "settled" },
			{ appConversation: "app/needs-input", status: "needs_input" },
		],
	}));
	const byId = new Map(list.side.map((row) => [row.id, row]));

	expect(byId.get("app/own")?.mark).toBe("working");
	expect(byId.get("app/kid-root")?.mark).toBe("working");
	expect(byId.get("app/grand-root")?.mark).toBe("working");
	expect(byId.get("app/delegated")?.mark).toBe("working");
	expect(byId.get("app/delegated-kid-root")?.mark).toBe("working");
	expect(byId.get("app/settled")?.mark).toBeNull();
	expect(byId.get("app/needs-input")?.mark).toBeNull();
	expect(byId.get("app/new-over-kid")?.mark).toBe("new");
	expect(byId.get("app/working-over-new")?.mark).toBe("working");
});

test("T9: an open, seen new reply keeps its raw side place until the operator leaves", () => {
	const openAndSeen = { open: "app/one", seen: "app/one" };
	const first = buildHome(base([conv("one", { newReply: 3 })], openAndSeen), null);
	const afterRead = buildHome(base([
		conv("one"),
		conv("newer", { newReply: 9, updatedAt: time(9) }),
	], openAndSeen), first.hold);
	const left = buildHome(base([conv("one")]), afterRead.hold);

	expect(first.list.side[0]?.id).toBe("app/one");
	expect(first.list.side[0]?.mark).toBeNull();
	expect(first.hold?.place.section).toBe("side");
	expect(afterRead.hold).toBe(first.hold);
	expect(afterRead.list.side.map((row) => row.id)).toContain("app/one");
	expect(left.hold).toBeNull();
	expect(left.list.side.map((row) => row.id)).toContain("app/one");
});

test("T11: pin changes invalidate a side hold; archived chats disappear; kid holds parent", () => {
	const start = buildHome(base([conv("one")], { open: "app/one", seen: "app/one" }), null);
	const pinned = buildHome(base([conv("one", { pinnedAt: time(2) })], {
		open: "app/one",
		seen: "app/one",
	}), start.hold);
	const archived = buildHome(base([conv("one", { archivedAt: time(8) })], {
		open: "app/one",
		seen: "app/one",
	}), start.hold);
	const parent = buildHome(base([
		conv("parent"),
		conv("kid", { parentId: "app/parent" }),
	], { open: "app/kid", seen: "app/kid" }), null);
	const stable = buildHome(base([conv("one")], { open: "app/one", seen: "app/one" }), start.hold);

	expect(pinned.list.side[0]?.conv.pinnedAt).not.toBeNull();
	expect(archived.list.active).toEqual([]);
	expect(parent.hold?.id).toBe("app/parent");
	expect(stable.hold).toBe(start.hold);
});

test("T-B1: side chats stay out of Active and sort marks before pinned and unmarked rows", () => {
	const list = chatRows(base([
		conv("plain-old", { updatedAt: time(1) }),
		conv("pinned", { pinnedAt: time(1), updatedAt: time(1) }),
		conv("new-old", { newReply: 1, updatedAt: time(2) }),
		conv("new-latest", { newReply: 2, updatedAt: time(9) }),
		conv("needs", { updatedAt: time(1) }),
		conv("working", { busy: true }),
	], { attention: [item("app/needs", "Needs input")] }));
	expect(list.active).toEqual([]);
	expect(list.side.map((row) => row.id)).toEqual([
		"app/needs", "app/new-latest", "app/new-old", "app/working",
		"app/pinned", "app/plain-old",
	]);
});

test("T-B3: closed Little Goblin folds urgent side marks; open keeps roll mark only", () => {
	const sideNeeds = conv("needs", { title: "Need chat" });
	const sideNew = conv("new", { title: "Reply chat", newReply: 2 });
	const roll = conv("roll", { newReply: 1 });
	const attention = [item(sideNeeds.id, "Approve this")];
	const closed = chatRows(base([sideNeeds, sideNew], {
		chain: [roll], attention,
	}));
	expect(closed.rolling).toMatchObject({ mark: "needs", line: "Approve this", sideTarget: sideNeeds.id });
	const newClosed = chatRows(base([sideNew], { chain: [conv("roll")] }));
	expect(newClosed.rolling).toMatchObject({ mark: "new", line: "New reply in Reply chat", sideTarget: sideNew.id });
	const open = chatRows(base([sideNeeds, sideNew], {
		chain: [roll], attention, sideChatsOpen: true,
	}));
	expect(open.rolling).toMatchObject({ mark: "new", line: "roll reply", sideTarget: null });
});

test("T-B4: open Goblin context includes rolls and loose chats, not bot chats", () => {
	const roll = conv("roll");
	const rollKid = conv("roll-kid", { parentId: roll.id });
	const side = conv("side");
	const sideKid = conv("side-kid", { parentId: side.id });
	const bot = conv("bot");
	const make = (open: string | null, conversations: Conv[], chain: Conv[] = []) =>
		chatRows(base(conversations, { open, chain, bots: [{ id: "b", name: "B", instructions: "", folder: null, model: null, thinking: null, mainConversationId: bot.id, sideConversationIds: [], canMoveBack: false }] })).openInGoblin;
	expect(make(roll.id, [roll], [roll])).toBe(true);
	expect(make(rollKid.id, [roll, rollKid], [roll])).toBe(true);
	expect(make(side.id, [side])).toBe(true);
	expect(make(sideKid.id, [side, sideKid])).toBe(true);
	expect(make(bot.id, [bot])).toBe(false);
	expect(make(null, [])).toBe(false);
});

test("subagents never have rows, including pinned, orphaned, and archived-parent children", () => {
	const list = chatRows(base([
		conv("root"),
		conv("child", { parentId: "app/root" }),
		conv("pinned", { parentId: "app/root", pinnedAt: time(1) }),
		conv("orphan", { parentId: "app/missing" }),
		conv("archived-parent", { archivedAt: time(9) }),
		conv("archived-child", { parentId: "app/archived-parent" }),
	]));
	const rows = [...list.active, ...list.side];
	expect(rows.map((row) => row.id)).toEqual(["app/root"]);
	expect(rows.find((row) => row.id === "app/root")).not.toHaveProperty("kids");
});

test("a busy subagent marks its parent working without getting a row", () => {
	const list = chatRows(base([
		conv("parent"),
		conv("child", { parentId: "app/parent", busy: true }),
	]));
	expect(list.side.map((row) => [row.id, row.mark]))
		.toEqual([["app/parent", "working"]]);
});

test("a subagent question marks the parent needs", () => {
	const list = chatRows(base([
		conv("parent"),
		conv("child", { parentId: "app/parent" }),
	], { attention: [item("app/child", "Child question")] }));
	expect(list.side.map((row) => [row.id, row.mark]))
		.toEqual([["app/parent", "needs"]]);
});

test("subagents of a roll never show in the Rolling row; busy still marks Rolling working", () => {
	const rollNew = conv("roll-new", { updatedAt: time(1) });
	const list = chatRows(base([
		conv("child", { parentId: rollNew.id, busy: true }),
	], { chain: [rollNew] }));
	expect(list.active).toEqual([]);
	expect(list.side).toEqual([]);
	expect(list.rolling.mark).toBe("working");
	expect(list.rolling).not.toHaveProperty("kids");
});

test("T13: needs outranks work and unread reply; running and needs-input delegations differ", () => {
	const roll = conv("roll", { busy: true, newReply: 1 });
	const list = chatRows(base([
		conv("needs-kid", { parentId: roll.id }),
		conv("delegated-kid", { parentId: roll.id }),
		conv("input-kid", { parentId: roll.id }),
	], {
		chain: [roll],
		attention: [item("app/needs-kid", "Question")],
		delegations: [
			{ appConversation: "app/delegated-kid", status: "running" },
			{ appConversation: "app/input-kid", status: "needs_input" },
		],
	}));

	expect(list.rolling.mark).toBe("needs");
});

test("T13: the rolling line is the question, then Working, then the newest roll's preview", () => {
	const newest = conv("newest", { title: null, preview: "newest words" });
	const older = conv("older", { preview: "older words" });
	const line = (chain: Conv[], attention: AppAttentionItem[] = []) =>
		chatRows(base([], { chain, attention })).rolling.line;

	expect(line([newest, older])).toBe("newest words");
	expect(line([newest, { ...older, newReply: 3 }])).toBe("newest words");
	expect(line([newest, { ...older, busy: true }])).toBe("Working");
	expect(line([newest, { ...older, busy: true }], [item("app/older", "Old question")]))
		.toBe("Old question");
});

const goblin = (main: string, earlier: string[] = []): NonNullable<HomeInput["bots"]>[number] => ({
	id: "bot-1",
	name: "Scout",
	instructions: "",
	folder: null,
	model: null,
	thinking: null,
	canMoveBack: false,
	mainConversationId: `app/${main}`,
	previousMainConversationIds: earlier.map((id) => `app/${id}`),
	sideConversationIds: [],
});

test("a bot keeps its earlier main chats and their children out of the Goblin side chats", () => {
	const list = chatRows(base([
		conv("main"),
		conv("earlier"),
		conv("child", { parentId: "app/earlier" }),
		conv("grandchild", { parentId: "app/main" }),
		conv("mine"),
	], { bots: [goblin("main", ["earlier"])] }));

	expect(list.side.map((row) => row.id)).toEqual(["app/mine"]);
	expect(list.botByChatId.get("app/child")?.id).toBe("bot-1");
	expect(list.botByChatId.get("app/grandchild")?.id).toBe("bot-1");
});

test("the open chat keeps its place while something newer arrives", () => {
	const open = { open: "app/one", seen: "app/one" };
	const first = buildHome(base([conv("one", { updatedAt: time(3) })], open), null);
	const next = buildHome(base([
		conv("one", { updatedAt: time(3) }),
		conv("newer", { updatedAt: time(9) }),
	], open), first.hold);
	const busy = buildHome(base([
		conv("one", { updatedAt: time(9) }),
		conv("newer", { updatedAt: time(5) }),
	], open), first.hold);

	expect(next.list.side.map((row) => row.id)).toEqual(["app/newer", "app/one"]);
	expect(busy.list.side.map((row) => row.id)).toEqual(["app/newer", "app/one"]);
});

test("a side chat with a new reply does not hide a question in the Rolling chat", () => {
	const roll = conv("roll");
	const list = chatRows(base([conv("side", { newReply: 2 })], {
		chain: [roll],
		attention: [item(roll.id, "Allow the send?")],
	}));

	expect(list.rolling).toMatchObject({ mark: "needs", line: "Allow the send?", sideTarget: null });
});

test("chats that name each other as parent are left out without hanging", () => {
	const list = chatRows(base([
		conv("a", { parentId: "app/b" }),
		conv("b", { parentId: "app/a" }),
		conv("self", { parentId: "app/self" }),
		conv("fine"),
	]));

	expect(list.side.map((row) => row.id)).toEqual(["app/fine"]);
});

test("a new reply still shows while that chat's delegation runs", () => {
	const list = chatRows(base([conv("one", { newReply: 4 })], {
		delegations: [{ appConversation: "app/one", status: "running" }],
	}));

	expect(list.side[0]?.mark).toBe("new");
});

test("a chat with no date goes after the dated ones", () => {
	const list = chatRows(base([
		conv("undated", { updatedAt: "" }),
		conv("dated", { updatedAt: time(2) }),
	]));

	expect(list.side.map((row) => row.id)).toEqual(["app/dated", "app/undated"]);
});
