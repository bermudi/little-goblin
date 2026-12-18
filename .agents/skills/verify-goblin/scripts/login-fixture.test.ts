import { expect, test } from "bun:test";
import { join } from "node:path";

async function freePort(): Promise<number> {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
	const port = server.port;
	await server.stop(true);
	return port;
}

test.skipIf(Bun.which("python3") === null)("login fixture serves one reviewable form and a signed-in page", async () => {
	const port = await freePort();
	const proc = Bun.spawn(["python3", join(import.meta.dir, "login-fixture.py"), String(port)], {
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const base = `http://127.0.0.1:${port}`;
		let login: Response | undefined;
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			if (proc.exitCode !== null) throw new Error(`login fixture exited with ${proc.exitCode}`);
			try {
				login = await fetch(`${base}/login`);
				break;
			} catch {
				await Bun.sleep(100);
			}
		}
		if (login === undefined) throw new Error("login fixture did not answer on /login");
		expect(login.ok).toBe(true);
		const page = await login.text();
		expect(page.match(/<form\b/g) ?? []).toHaveLength(1);
		expect(page.match(/<input\b[^>]*\bname="user"/g) ?? []).toHaveLength(1);
		expect(page.match(/<input\b[^>]*\btype="text"/g) ?? []).toHaveLength(1);
		expect(page.match(/<input\b[^>]*\bname="password"/g) ?? []).toHaveLength(1);
		expect(page.match(/<input\b[^>]*\btype="password"/g) ?? []).toHaveLength(1);
		expect(page.match(/type="submit"/g) ?? []).toHaveLength(1);
		expect(page).toContain('method="post"');
		expect(page).toContain('action="/auth"');

		const submitted = await fetch(`${base}/auth`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "user=verify-user&password=verify-password",
		});
		expect(submitted.ok).toBe(true);
		const home = await submitted.text();
		expect(home).toContain("<title>fixture home</title>");
		expect(home).toContain("signed in");
		expect(home.match(/<form\b/g) ?? []).toHaveLength(0);

		const missing = await fetch(`${base}/missing`);
		expect(missing.status).toBe(404);
	} finally {
		proc.kill();
		await proc.exited;
	}
});
