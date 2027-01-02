import { describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { fallbackLabel, fallbackSentence, lastFallback } from "./modelFallback.ts";

const names: Record<string, string> = {
	"anthropic/claude-opus-5.6": "Claude Opus 5.6",
	"anthropic/claude-fable-5": "Claude Fable 5",
	"anthropic/claude-opus-4.5": "Claude Opus 4.5",
	"deepseek/deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1214",
	"openrouter/opus-x": "Claude Opus 5",
};

const friendly = (ref: string): string => names[ref] ?? ref.split("/").pop() ?? ref;

function reply(
	id: string,
	model: string,
	from?: Array<{ ref: string; reason: string }>,
): UIMessage {
	return {
		id,
		role: "assistant",
		parts: [{ type: "text", text: "hello" }],
		...(from === undefined
			? { metadata: { model, durationMs: 1000 } }
			: { metadata: { model, durationMs: 1000, fallback: { from } } }),
	};
}

describe("fallbackLabel", () => {
	test("desktop keeps the selected model's full name and shortens the serving one", () => {
		expect(
			fallbackLabel("anthropic/claude-opus-5.6", "deepseek/deepseek-v4.1-flash", friendly, false),
		).toEqual({ from: "Opus 5.6", to: "DeepSeek" });
	});

	test("phone shortens both names", () => {
		expect(
			fallbackLabel("anthropic/claude-opus-5.6", "deepseek/deepseek-v4.1-flash", friendly, true),
		).toEqual({ from: "Opus", to: "DeepSeek" });
	});

	test("an id without a catalog name shows its ref tail", () => {
		expect(fallbackLabel("prov/opus-5.6", "prov/deepseek-v4", friendly, false)).toEqual({
			from: "opus-5.6",
			to: "deepseek-v4",
		});
		expect(fallbackLabel("prov/opus-5.6", "prov/deepseek-v4", friendly, true)).toEqual({
			from: "opus-5.6",
			to: "deepseek-v4",
		});
	});

	test("same short name with different providers uses the provider names", () => {
		expect(
			fallbackLabel("anthropic/claude-opus-5.6", "openrouter/opus-x", friendly, false),
		).toEqual({ from: "anthropic", to: "openrouter" });
		expect(
			fallbackLabel("anthropic/claude-opus-5.6", "openrouter/opus-x", friendly, true),
		).toEqual({ from: "anthropic", to: "openrouter" });
	});

	test("same short name and same provider uses full names on both sides", () => {
		expect(
			fallbackLabel("anthropic/claude-opus-5.6", "anthropic/claude-opus-4.5", friendly, false),
		).toEqual({ from: "Opus 5.6", to: "Opus 4.5" });
		expect(
			fallbackLabel("anthropic/claude-opus-5.6", "anthropic/claude-opus-4.5", friendly, true),
		).toEqual({ from: "Opus 5.6", to: "Opus 4.5" });
	});

	test("a bare Claude name keeps its text", () => {
		const bare = (ref: string): string => (ref === "p/x" ? "Claude" : "DeepSeek V4");
		expect(fallbackLabel("p/x", "p/y", bare, false)).toEqual({ from: "Claude", to: "DeepSeek" });
	});
});

describe("lastFallback", () => {
	const selected = "anthropic/claude-opus-5.6";
	const fallback = reply("a1", "deepseek/deepseek-v4.1-flash", [
		{ ref: selected, reason: "quota exhausted" },
	]);

	test("returns the serving ref and misses for the newest reply", () => {
		expect(lastFallback([fallback], selected)).toEqual({
			servedBy: "deepseek/deepseek-v4.1-flash",
			from: [{ ref: selected, reason: "quota exhausted" }],
		});
	});

	test("null without turn metadata", () => {
		expect(
			lastFallback([{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }], selected),
		).toBeNull();
	});

	test("null when the newest reply came from the selected model after an older fallback reply", () => {
		expect(lastFallback([fallback, reply("a2", selected)], selected)).toBeNull();
	});

	test("null when the selection changed since the fallback reply", () => {
		expect(lastFallback([fallback], "anthropic/claude-fable-5")).toBeNull();
	});

	test("a turn with no reply after the fallback keeps its state", () => {
		const stopped: UIMessage = {
			id: "s1",
			role: "system",
			parts: [{ type: "text", text: "Stopped." }],
			metadata: { unlanded: { kind: "aborted", runId: "r1" } },
		};
		expect(lastFallback([fallback, stopped], selected)?.servedBy).toBe("deepseek/deepseek-v4.1-flash");
	});
});

describe("fallbackSentence", () => {
	test("names each miss and who answered last", () => {
		expect(
			fallbackSentence(
				{
					servedBy: "deepseek/deepseek-v4.1-flash",
					from: [
						{ ref: "anthropic/claude-opus-5.6", reason: "quota exhausted" },
						{ ref: "anthropic/claude-fable-5", reason: "overloaded" },
					],
				},
				friendly,
			),
		).toBe(
			"Claude Opus 5.6: quota exhausted; Claude Fable 5: overloaded. DeepSeek V4.1 Flash 1214 answered last.",
		);
	});
});
