#!/usr/bin/env bun
import { z } from "zod";

const origin = process.env.GOBLIN_VERIFY_MAIL_ORIGIN;
if (process.env.GOBLIN_VERIFY_INSTANCE === undefined || origin === undefined || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
	process.stderr.write("fake gws: runs only inside a verify-goblin instance with GOBLIN_VERIFY_MAIL=1\n");
	process.exit(2);
}
const reply = z.object({ code: z.number(), stdout: z.string(), stderr: z.string() });
const response = await fetch(`${origin}/fixture-gws`, {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ args: process.argv.slice(2) }),
});
const result = reply.parse(await response.json());
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.code);
