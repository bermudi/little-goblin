import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { paths } from "../home-layout.ts";
import { setup } from "./app-testing.ts";

test("prompt review routes validate requests, bind the shown hash, and use app auth", async () => {
	const h = setup();
	try {
		mkdirSync(paths.workspace(), { recursive: true });
		writeFileSync(paths.soul(), "Soul");
		mkdirSync(paths.agents(), { recursive: true });
		writeFileSync(paths.user(), "User v1");
		const listed = await h.call("/api/app/prompt-inputs");
		expect(listed.status).toBe(200);
		expect(listed.headers.get("cache-control")).toBe("no-store");
		const body = await listed.json() as { inputs: Array<{ key: string; sha256: string | null; trust: string }> };
		const user = body.inputs.find((input) => input.key === paths.user())!;
		expect(user.trust).toBe("untrusted");
		const summary = await h.call("/api/app/prompt-inputs?summary=1");
		const summaryBody = await summary.json() as { untrusted: number; total: number };
		expect(summaryBody).toEqual({ untrusted: body.inputs.filter((input) => input.trust === "untrusted").length, total: body.inputs.length });
		expect(summaryBody).not.toHaveProperty("inputs");

		const wrongMethod = await h.call("/api/app/prompt-inputs/trust");
		expect(wrongMethod.status).toBe(405);
		const wrongType = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "{}",
		});
		expect(wrongType.status).toBe(415);
		const badJson = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{",
		});
		expect(badJson.status).toBe(400);
		const badBody = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key: paths.user(), sha256: "bad", extra: true }),
		});
		expect(badBody.status).toBe(400);
		const gone = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key: "not-a-current-input", sha256: "0".repeat(64) }),
		});
		expect(gone.status).toBe(404);

		writeFileSync(paths.user(), "User v2");
		const changed = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key: user.key, sha256: user.sha256 }),
		});
		expect(changed.status).toBe(409);

		const trustedHash = (await (await h.call("/api/app/prompt-inputs")).json() as {
			inputs: Array<{ key: string; sha256: string | null }>;
		}).inputs.find((input) => input.key === paths.user())!.sha256!;
		const crossOrigin = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: {
				origin: "http://attacker.local:1234",
				"content-type": "application/json",
			},
			body: JSON.stringify({ key: paths.user(), sha256: trustedHash }),
		}, null);
		expect(crossOrigin.status).toBe(403);

		const trusted = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key: paths.user(), sha256: trustedHash }),
		});
		expect(trusted.status).toBe(200);
		expect(await trusted.json()).toEqual({ status: "trusted" });

		const unreadable = await h.call("/api/app/prompt-inputs");
		const unreadableBody = await unreadable.json() as {
			inputs: Array<{ key: string; text: string | null; trust: string }>;
		};
		expect(unreadableBody.inputs.find((input) => input.key === paths.agents())).toMatchObject({
			text: null,
			trust: "untrusted",
		});
		const refusedUnreadable = await h.call("/api/app/prompt-inputs/trust", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key: paths.agents(), sha256: "0".repeat(64) }),
		});
		expect(refusedUnreadable.status).toBe(422);
	} finally {
		h.http.stop();
	}
});
