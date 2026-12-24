import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";

const CLI = join(import.meta.dir, "goblin-cli.ts");
const request = z.object({ id: z.number(), argv: z.array(z.string()) });

const { GOBLIN_CHANNEL_FD: _inherited, ...outside } = process.env;

function withChannel(
	onRequest: (raw: unknown, proc: Bun.Subprocess<"ignore", "pipe", "pipe">) => void,
): Bun.Subprocess<"ignore", "pipe", "pipe"> {
	const proc: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn([process.execPath, CLI, "note"], {
		env: { ...outside, GOBLIN_CHANNEL_FD: "3" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		ipc: (raw: unknown) => onRequest(raw, proc),
		serialization: "json",
	});
	return proc;
}

const ran = async (proc: Bun.Subprocess<"ignore", "pipe", "pipe">) => ({
	stdout: await new Response(proc.stdout).text(),
	stderr: await new Response(proc.stderr).text(),
	code: await proc.exited,
});

describe("the goblin command inside a shell call", () => {
	test("run outside Goblin it says where it works", async () => {
		const proc = Bun.spawn([process.execPath, CLI, "note"], {
			env: outside,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const got = await ran(proc);
		expect(got.code).toBe(75);
		expect(got.stderr).toContain("only inside Goblin's bash tool");
	});

	test("it takes the answer to its own request and no other", async () => {
		const proc = withChannel((raw, child) => {
			const { id } = request.parse(raw);
			child.send({ id: id + 1, stdout: "someone else's", stderr: "", code: 1 });
			child.send({ id, stdout: "mine", stderr: "", code: 0 });
		});
		expect(await ran(proc)).toEqual({ stdout: "mine", stderr: "", code: 0 });
	});

	test("it ends instead of waiting when the channel closes first", async () => {
		const proc = withChannel((_raw, child) => child.disconnect());
		const got = await ran(proc);
		expect(got.code).toBe(75);
		expect(got.stderr).toContain("has ended");
	});
});
