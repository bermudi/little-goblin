import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appAddress } from "../../conversation-address.ts";
import { openStore, type ConversationStore } from "../../conversation.ts";
import type { Message } from "../../message.ts";
import { openSources } from "../../sources.ts";
import { tmpDb } from "../../testkit.ts";
import { fenceTools } from "../../turn/tool-fence.ts";
import { historySearchTool } from "./history.ts";

type Line = readonly ["user" | "assistant", string];

const FILLER = "Here is the longer comparison we went through, with the trade-offs for each option. ".repeat(12);

const ROLLS: Readonly<Record<string, readonly Line[]>> = {
	kitchen: [
		["user", "The kitchen one is leaking again. Which dishwasher should replace it?"],
		["assistant", "The Bosch Series 4 fits the 60 cm gap and costs 549 euros."],
		["user", "ok go with that one, order after payday"],
	],
	dentist: [
		["user", "book me a cleaning at Dr. Okafor, mornings only"],
		["assistant", "Booked for Tuesday the 14th at 08:30. They need the insurance card."],
	],
	garden: [
		["user", "why are the tomato leaves curling?"],
		["assistant", "Most likely uneven watering. Water deeply every second day and add mulch."],
	],
	router: [
		["user", "the wifi upstairs keeps dropping"],
		["assistant", `${FILLER}The fix that worked was moving the mesh node to the landing and forcing channel 11.`],
	],
	viaje: [
		["user", "¿qué hotel reservamos en Oporto?"],
		["assistant", "La habitación quedó en la Pensión Aurora, cancelación gratis hasta el viernes."],
	],
	hike: [
		["user", "what should we do about the weather for the hike"],
		["assistant", "We decided to leave at nine, because the rain comes later in the day."],
	],
	budget: [
		["user", "how much did we spend on groceries last month?"],
		["assistant", "You spent 412 euros, about the same as the month before."],
	],
};

const BACKGROUND = ("passport boiler bicycle lease guitar sourdough aquarium printer vaccine tyres " +
	"curtains invoice sofa podcast marathon chess kayak beehive attic piano").split(" ");

const SMALL_TALK: readonly ((topic: string) => readonly Line[])[] = [
	(t) => [["user", `what did we decide about the ${t}?`], ["assistant", `We decided to wait on the ${t} until the price drops next month.`]],
	(t) => [["user", `how much was the ${t} going to cost?`], ["assistant", `The ${t} was quoted at 120 euros, and the time to deliver is two weeks.`]],
	(t) => [["user", `can you remind me what the plan for the ${t} is`], ["assistant", `The plan is to look at the ${t} on Saturday. I will ask about it on Friday.`]],
	(t) => [["user", `¿qué decidimos sobre el ${t}?`], ["assistant", `Quedamos en esperar con el ${t} hasta el viernes, por el precio.`]],
];

const CASES: readonly (readonly [query: string, roll: string, evidence: string])[] = [
	["Bosch dishwasher", "kitchen", "Bosch"],
	["dishwasher decision", "kitchen", "dishwasher"],
	["what did we decide about the dishwasher?", "kitchen", "dishwasher"],
	["how much was the Bosch dishwasher going to cost", "kitchen", "Bosch"],
	["dentist cleaning appointment time", "dentist", "cleaning"],
	["Okafor appointment Tuesday", "dentist", "Tuesday"],
	["what time is the cleaning with Okafor", "dentist", "Okafor"],
	["tomato leaves watering advice", "garden", "tomato"],
	["wifi mesh node channel fix", "router", "channel 11"],
	["what did we do about channel hopping?", "router", "channel 11"],
	["any luck with the landing?", "router", "landing and forcing"],
	["¿qué hotel reservamos para el viaje a Oporto?", "viaje", "Oporto"],
	["hotel Oporto habitacion cancelacion", "viaje", "Pensión Aurora"],
];

let next = 0;
const message = ([role, text]: Line): Message => ({
	id: `line-${++next}`,
	role,
	parts: [{ type: "text", text }],
});

function toolFor(store: ConversationStore, conversationId: string) {
	return async (query: string, limit = 3): Promise<string> => {
		const tool = historySearchTool({
			store,
			conversationId,
			isExcluded: () => false,
			botIdFor: (id) => store.bots.membership(id)?.botId ?? null,
		});
		const result: unknown = await tool.execute?.({ action: "search", query, limit }, { toolCallId: "search" });
		if (typeof result !== "string") throw new Error(`search failed: ${JSON.stringify(result)}`);
		return result;
	};
}

describe("a fresh roll finds what an earlier roll settled", () => {
	let store: ConversationStore;

	beforeAll(() => {
		store = openStore(tmpDb("goblin-history-recall-"));
		for (const [name, lines] of Object.entries(ROLLS)) {
			store.append(store.resolve(appAddress(name), "/w").id, lines.map(message));
		}
		for (const topic of BACKGROUND) {
			SMALL_TALK.forEach((talk, i) => {
				store.append(store.resolve(appAddress(`${topic}-${i}`), "/w").id, talk(topic).map(message));
			});
		}
	});

	afterAll(() => {
		store.close();
	});

	test.each([...CASES])("%s", async (query, roll, evidence) => {
		const fresh = store.resolve(appAddress(`fresh-${++next}`), "/w");
		store.append(fresh.id, [message(["user", query])]);
		try {
			const result = await toolFor(store, fresh.id)(query);
			expect(result).toContain(`(app/${roll})`);
			expect(result).toContain(evidence);
			expect(result).not.toContain(`(${fresh.id})`);
		} finally {
			store.db.run("DELETE FROM events WHERE conversation_id = ?", [fresh.id]);
		}
	});

	test.each(["leaking", "Bosch Series", "cancelación gratis"])("a query one message fully matches stays exact: %s", async (query) => {
		const fresh = store.resolve(appAddress(`fresh-${++next}`), "/w");
		const result = await toolFor(store, fresh.id)(query, 8);
		expect(result.match(/^\d+\. /gm)).toHaveLength(1);
		expect(result).not.toContain("No message has every word");
	});

	test("a partial result says so, and a word nobody used still finds nothing", async () => {
		const fresh = store.resolve(appAddress(`fresh-${++next}`), "/w");
		const search = toolFor(store, fresh.id);
		expect(await search("dishwasher decision")).toStartWith("No message has every word of the query.");
		expect(await search("submarine periscope")).toBe("No past conversations match.");
	});
});

describe("partial matches keep the limits of a search", () => {
	test("an excluded chat and another bot's chat stay out", async () => {
		const store = openStore(tmpDb("goblin-history-recall-"));
		try {
			const excluded = store.resolve(appAddress("excluded"), "/w");
			store.append(excluded.id, [message(["user", "the dishwasher is a secret present"])]);
			store.setMeta(excluded.id, { memoryExcluded: true });
			const outside = store.resolve(appAddress("outside"), "/w");
			store.append(outside.id, [message(["user", "the dishwasher is ordered"])]);
			const bot = store.resolve(appAddress("bot-main"), "/w");
			store.append(bot.id, [message(["user", "sharpen the chisel"])]);

			const seen = await toolFor(store, store.resolve(appAddress("fresh"), "/w").id)("dishwasher decision", 8);
			expect(seen).toContain(outside.id);
			expect(seen).not.toContain(excluded.id);

			expect(store.bots.convertSideChat(bot.id, "Workshop", 0, () => false).kind).toBe("converted");
			expect(await toolFor(store, bot.id)("dishwasher decision", 8)).toBe("No past conversations match.");
		} finally {
			store.close();
		}
	});

	test("excluded volume cannot make a common word distinctive", async () => {
		const store = openStore(tmpDb("goblin-history-recall-"));
		try {
			const old = store.resolve(appAddress("old"), "/w");
			store.append(old.id, [
				message(["assistant", "Bosch dishwasher"]),
				...Array.from({ length: 8 }, () => message(["user", "the other decision"])),
			]);
			const excluded = store.resolve(appAddress("excluded"), "/w");
			store.setMeta(excluded.id, { memoryExcluded: true });
			store.append(excluded.id, Array.from({ length: 100 }, () => message(["user", "private"])));
			const fresh = store.resolve(appAddress("fresh"), "/w");
			const result = await toolFor(store, fresh.id)("dishwasher decision");
			expect(result).toContain("Bosch dishwasher");
			expect(result).not.toContain("the other decision");
		} finally {
			store.close();
		}
	});

	test.each(["anchored", "split"])("the %s reply remains searchable after its start is folded", async (kind) => {
		const store = openStore(tmpDb("goblin-history-recall-"));
		try {
			const chat = store.resolve(appAddress("fold"), "/w");
			store.append(chat.id, [message(["user", "inspect the boiler"])]);
			const reply = message(["assistant", "boiler serial QX-77"]);
			reply.parts.push({ type: "step-start" }, { type: "text", text: "inspection complete" });
			store.append(chat.id, [reply], { anchorSeq: 1 });
			store.setCompaction(chat.id, {
				boundarySeq: 1,
				summary: "inspection",
				tokensBefore: 42,
				model: "fake/model",
				createdAt: "2026-01-01T00:00:00Z",
				split: kind === "split" ? { seq: 2, part: 1 } : null,
			});
			expect(JSON.stringify(store.modelEntries(chat.id))).not.toContain("QX-77");
			expect(await toolFor(store, chat.id)("QX-77")).toContain("boiler serial");
		} finally {
			store.close();
		}
	});

	test("a repeated question still finds the decision at a one-hit limit", async () => {
		const store = openStore(tmpDb("goblin-history-recall-"));
		try {
			const question = "what did we decide about the dishwasher?";
			store.append(store.resolve(appAddress("old"), "/w").id, [message(["assistant", "Bosch dishwasher for 549 euros"])]);
			store.append(store.resolve(appAddress("middle"), "/w").id, [message(["user", question])]);
			const search = toolFor(store, store.resolve(appAddress("new"), "/w").id);
			const result = await search(question, 1);
			expect(result).toContain("Bosch dishwasher");
			expect(result).not.toContain(question);
		} finally {
			store.close();
		}
	});

	test("a chat finds its own folded messages, not the ones it can still see", async () => {
		const store = openStore(tmpDb("goblin-history-recall-"));
		try {
			const chat = store.resolve(appAddress("long"), "/w");
			store.append(chat.id, [
				message(["user", "the boiler serial is QX-77"]),
				message(["assistant", "noted"]),
				message(["user", "which boiler serial number was it?"]),
			]);
			store.setCompaction(chat.id, {
				boundarySeq: 2,
				summary: "boiler talk",
				tokensBefore: 42,
				model: "fake/model",
				createdAt: "2026-01-01T00:00:00Z",
			});
			const result = await toolFor(store, chat.id)("boiler serial number", 8);
			expect(result).toContain("QX-77");
			expect(result).not.toContain("which boiler");
		} finally {
			store.close();
		}
	});

	test("an untrusted partial match marks the searching chat", async () => {
		const store = openStore(tmpDb("goblin-history-recall-"));
		try {
			const old = store.resolve(appAddress("old"), "/w");
			store.append(old.id, [message(["user", "the dishwasher page said 549 euros"])]);
			const searcher = store.resolve(appAddress("searcher"), "/w");
			const sources = openSources(store.db);
			const tools = fenceTools({
				tools: {
					history_search: historySearchTool({
						store,
						conversationId: searcher.id,
						isExcluded: () => false,
						botIdFor: () => null,
						historyTrusted: () => false,
					}),
				},
				convId: searcher.id,
				epoch: 1,
				journal: undefined,
				checkAuthority: () => {},
				sources,
			});
			const search = tools.history_search;
			if (search === undefined || !("execute" in search)) throw new Error("history_search is not executable");
			expect(await search.execute({ action: "search", query: "dishwasher decision" }, { toolCallId: "partial" }))
				.toContain(old.id);
			expect(sources.isMarked(searcher.id)).toBe(true);
		} finally {
			store.close();
		}
	});
});
