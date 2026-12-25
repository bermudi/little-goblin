import { describe, expect, test } from "bun:test";
import type { AuthStore } from "../auth.ts";
import type { CacheObservation } from "../cache-observation.ts";
import type { Config } from "../config-schema.ts";
import { makeTitleFor, sanitizeTitle } from "./title.ts";

describe("sanitizeTitle", () => {
	test("strips decoration the model was told not to add", () => {
		expect(sanitizeTitle('"Math questions"\nmore text here')).toBe("Math questions");
		expect(sanitizeTitle("## Project planning.")).toBe("Project planning");
		expect(sanitizeTitle("\n\nTrip plans")).toBe("Trip plans");
		expect(sanitizeTitle("**Deploy  checklist**")).toBe("Deploy checklist");
		expect(sanitizeTitle('"Math questions".')).toBe("Math questions");
		expect(sanitizeTitle('"Math questions')).toBe("Math questions");
		expect(sanitizeTitle("## Plans ##")).toBe("Plans");
	});

	test("keeps a mark that is part of the title", () => {
		expect(sanitizeTitle("Learning C#")).toBe("Learning C#");
		expect(sanitizeTitle('Notes on "Dune"')).toBe('Notes on "Dune"');
		expect(sanitizeTitle('"Dune" and "Solaris"')).toBe('"Dune" and "Solaris"');
		expect(sanitizeTitle("**Notes** on the **Dune** film")).toBe("**Notes** on the **Dune** film");
	});

	test("returns null when nothing usable remains", () => {
		expect(sanitizeTitle("")).toBeNull();
		expect(sanitizeTitle("   \n  ")).toBeNull();
		expect(sanitizeTitle('""')).toBeNull();
	});

	test("caps at the Telegram topic-name limit", () => {
		const long = `x`.repeat(200);
		expect(sanitizeTitle(long)).toHaveLength(128);
	});

	test("never exceeds 128 UTF-16 units and never splits an emoji", () => {
		const emoji = "😀".repeat(100);
		const cut = sanitizeTitle(emoji) ?? "";
		expect(cut.length).toBeLessThanOrEqual(128);
		expect([...cut].every((c) => c === "😀")).toBe(true);
		const odd = sanitizeTitle(`a${"😀".repeat(100)}`) ?? "";
		expect(odd.length).toBeLessThanOrEqual(128);
		expect([...odd].slice(1).every((c) => c === "😀")).toBe(true);
	});
});

interface Sent {
	model: string;
	max_tokens?: number;
	reasoning_effort?: string;
	messages: { role: string; content: string }[];
}

async function titling(
	config: Partial<Config>,
	run: (titleFor: ReturnType<typeof makeTitleFor>) => Promise<void>,
	purposes: (string | null)[] = [],
): Promise<Sent[]> {
	const sent: Sent[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			sent.push((await request.json()) as Sent);
			return Response.json({
				id: "t",
				object: "chat.completion",
				created: 0,
				model: "m",
				choices: [{ index: 0, message: { role: "assistant", content: '"Trip plans".' }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
		},
	});
	const auth: AuthStore = { resolve: async () => "key", has: () => true, names: () => [] };
	const endpoint = { kind: "openai-compatible", baseUrl: `http://127.0.0.1:${server.port}/v1`, auth: "local" };
	const current = {
		providers: { local: endpoint, zai: endpoint },
		thinking: "off",
		...config,
	} as unknown as Config;
	try {
		await run(makeTitleFor({
			configRef: { current, ttsDown: false },
			auth,
			observation: { begin: (call: { purpose: string | null }) => { purposes.push(call.purpose); } } as unknown as CacheObservation,
		}));
	} finally {
		await server.stop(true);
	}
	return sent;
}

describe("makeTitleFor", () => {
	test("the title model writes the title when one is set, uncapped", async () => {
		const sent = await titling({ titleModel: "local/small" }, async (titleFor) => {
			expect(await titleFor("plan a trip", { model: "local/chat" })).toBe("Trip plans");
		});
		expect(sent.map((s) => s.model)).toEqual(["small"]);
		expect(sent[0]?.max_tokens).toBeUndefined();
	});

	test("without a title model the chat's own model writes it under a small cap", async () => {
		const sent = await titling({}, async (titleFor) => {
			expect(await titleFor("plan a trip", { model: "local/chat" })).toBe("Trip plans");
		});
		expect(sent.map((s) => s.model)).toEqual(["chat"]);
		expect(sent[0]?.max_tokens).toBeLessThan(3_000);
	});

	test("with no model at all there is no title and no call", async () => {
		const sent = await titling({}, async (titleFor) => {
			expect(await titleFor("plan a trip")).toBeNull();
		});
		expect(sent).toEqual([]);
	});

	test("a title asks for the least thinking, and the call is counted as a titling call", async () => {
		const purposes: (string | null)[] = [];
		const sent = await titling(
			{
				titleModel: "zai/glm-5.3-flash",
				thinking: "high",
			},
			async (titleFor) => { await titleFor("plan a trip"); },
			purposes,
		);
		expect(purposes).toEqual(["topic-title"]);
		expect(sent[0]).toMatchObject({ reasoning_effort: "low" });
	});

	test("a re-title tells the model which title not to repeat", async () => {
		const sent = await titling({ titleModel: "local/small" }, async (titleFor) => {
			await titleFor("plan a trip", { avoid: "Holiday ideas" });
			await titleFor("plan a trip");
		});
		expect(sent[0]?.messages[0]?.content).toContain('"Holiday ideas"');
		expect(sent[1]?.messages[0]?.content).not.toContain("current title");
	});

	test("a huge first message is cut before it is sent, without splitting an emoji", async () => {
		const sent = await titling({ titleModel: "local/small" }, async (titleFor) => {
			await titleFor(`a${"😀".repeat(5_000)}`);
		});
		const user = sent[0]?.messages.find((m) => m.role === "user")?.content ?? "";
		expect(user.length).toBeLessThanOrEqual(2_000);
		expect(user.length).toBeGreaterThan(1_900);
		expect(user.isWellFormed()).toBe(true);
	});
});
