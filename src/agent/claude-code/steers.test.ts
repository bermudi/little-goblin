import { describe, expect, test } from "bun:test";
import { steerChannel } from "./steers.ts";
import type { ClaudeSteer } from "./translate.ts";

const steer = (uuid: string): ClaudeSteer => ({ uuid, prompt: { blocks: [{ kind: "text", text: uuid }] } });

describe("messages sent into a running Claude Code turn", () => {
	test("a reader gets each one in order, including those queued before the turn closed", async () => {
		const channel = steerChannel();
		channel.push(steer("first"));
		channel.push(steer("second"));
		channel.close();
		const seen: string[] = [];
		for await (const item of channel) seen.push(item.uuid);
		expect(seen).toEqual(["first", "second"]);
	});

	test("closing the turn ends a reader that is waiting", async () => {
		const channel = steerChannel();
		const reading = (async () => {
			const seen: string[] = [];
			for await (const item of channel) seen.push(item.uuid);
			return seen;
		})();
		await Bun.sleep(0);
		channel.push(steer("late"));
		await Bun.sleep(0);
		channel.close();
		expect(await reading).toEqual(["late"]);
	});

	test("what was drained is gone, and nothing can be sent after the close", () => {
		const channel = steerChannel();
		channel.push(steer("one"));
		expect(channel.drain().map((s) => s.uuid)).toEqual(["one"]);
		expect(channel.drain()).toEqual([]);
		channel.close();
		expect(() => channel.push(steer("two"))).toThrow("closed");
	});
});
