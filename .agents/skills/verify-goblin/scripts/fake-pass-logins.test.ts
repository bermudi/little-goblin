import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../../../../src/testkit.ts";

const script = join(import.meta.dir, "fake-pass-logins.ts");
const shareId = "verify-share-1011";

async function run(cwd: string, args: string[], input?: string, sessionDir = join(cwd, "pass-cli-task")) {
	const proc = Bun.spawn([script, ...args], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			PROTON_PASS_SESSION_DIR: sessionDir,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	if (input !== undefined) proc.stdin.write(input);
	proc.stdin.end();
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, code };
}

test("fake pass logins serves list, view, totp, create and modes", async () => {
	const dir = tmpDir("verify-fake-pass-");
	const items = [
		{
			share_id: shareId,
			id: "plainLoginItem0001",
			title: "Plain fixture login",
			username: "throwaway-plain-user",
			password: "throwaway-plain-pass",
			urls: ["http://127.0.0.1:8123/login"],
			has_totp: false,
		},
		{
			share_id: shareId,
			id: "totpLoginItem000001",
			title: "Code fixture login",
			username: "throwaway-code-user",
			password: "throwaway-code-pass",
			totp: "482915",
			urls: ["http://127.0.0.1:8123/login"],
			has_totp: true,
		},
	];
	writeFileSync(join(dir, "fake-pass-items.json"), JSON.stringify(items));

	const info = await run(dir, ["info", "--output", "json"]);
	expect(info.code).toBe(0);
	expect(JSON.parse(info.stdout)).toEqual({ personal_access_token_name: "[Agent] goblin-dev" });

	const list = await run(dir, ["item", "list", "--filter-type", "login", "--output", "json"]);
	expect(list.code).toBe(0);
	const listed = JSON.parse(list.stdout) as Array<Record<string, unknown>>;
	expect(listed).toHaveLength(2);
	expect(listed[0]).toMatchObject({
		share_id: shareId,
		id: "plainLoginItem0001",
		username: "throwaway-plain-user",
		has_totp: false,
	});
	expect(listed[0]).not.toHaveProperty("password");

	expect(await run(dir, ["item", "view", `pass://${shareId}/plainLoginItem0001/username`])).toMatchObject({
		code: 0,
		stdout: "throwaway-plain-user\n",
	});
	expect(await run(dir, ["item", "view", `pass://${shareId}/plainLoginItem0001/password`])).toMatchObject({
		code: 0,
		stdout: "throwaway-plain-pass\n",
	});
	expect(await run(dir, ["item", "totp", `pass://${shareId}/totpLoginItem000001`])).toMatchObject({
		code: 0,
		stdout: "482915\n",
	});

	const payload = {
		title: "http://127.0.0.1:8123 login",
		username: "throwaway-manual",
		password: "throwaway-manual-pass",
		urls: ["http://127.0.0.1:8123/login"],
	};
	const created = await run(
		dir,
		["item", "create", "login", "--share-id", shareId, "--from-template", "-"],
		JSON.stringify(payload),
	);
	expect(created.code).toBe(0);
	expect(created.stdout.trim().length).toBeGreaterThanOrEqual(16);
	const createdLines = readFileSync(join(dir, "fake-pass-created.jsonl"), "utf8").trim().split("\n");
	expect(JSON.parse(createdLines[0] ?? "{}")).toMatchObject({ shareId, ...payload });

	const createdId = created.stdout.trim();
	const listAfterCreate = await run(dir, ["item", "list", "--filter-type", "login", "--output", "json"]);
	expect(listAfterCreate.code).toBe(0);
	const listedAfterCreate = JSON.parse(listAfterCreate.stdout) as Array<Record<string, unknown>>;
	expect(listedAfterCreate.find((item) => item["id"] === createdId)).toMatchObject({
		share_id: shareId,
		username: "throwaway-manual",
		urls: ["http://127.0.0.1:8123/login"],
		has_totp: false,
	});
	expect(listedAfterCreate.find((item) => item["id"] === createdId)).not.toHaveProperty("password");
	expect(await run(dir, ["item", "view", `pass://${shareId}/${createdId}/username`])).toMatchObject({
		code: 0,
		stdout: "throwaway-manual\n",
	});
	expect(await run(dir, ["item", "view", `pass://${shareId}/${createdId}/password`])).toMatchObject({
		code: 0,
		stdout: "throwaway-manual-pass\n",
	});
	expect(await run(dir, ["item", "view", `pass://${shareId}/${createdId}/urls`])).toMatchObject({
		code: 0,
		stdout: "http://127.0.0.1:8123/login\n",
	});

	writeFileSync(join(dir, "fake-pass-mode"), "list-fail\n");
	const listFail = await run(dir, ["item", "list", "--filter-type", "login", "--output", "json"]);
	expect(listFail.code).toBe(5);
	expect(listFail.stderr).toContain("forced list failure");

	writeFileSync(join(dir, "fake-pass-mode"), "create-fail\n");
	const createFail = await run(
		dir,
		["item", "create", "login", "--share-id", shareId, "--from-template", "-"],
		JSON.stringify(payload),
	);
	expect(createFail.code).toBe(6);
	expect(readFileSync(join(dir, "fake-pass-created.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);

	writeFileSync(join(dir, "fake-pass-mode"), "");
	expect(await run(dir, ["info", "--output", "json"], undefined, join(dir, "other-session"))).toMatchObject({
		code: 15,
	});
	const argv = readFileSync(join(dir, "fake-pass-argv.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
	expect(argv.some((line) => line.join(" ") === `item create login --share-id ${shareId} --from-template -`)).toBe(true);
});
