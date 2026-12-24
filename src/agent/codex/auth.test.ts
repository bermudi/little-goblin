// Refresh tokens are single-use: a rotated pair must be written back
// (losing it invalidates the CLI's login), never POSTed twice, and a
// lost race adopts the sibling's pair instead of demanding a pointless
// re-login.

import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isTransientTurnFailure } from "../provider-errors.ts";
import { paths } from "../../home-layout.ts";
import { useHome } from "../../testkit.ts";
import { codexCredentials, resolveCodexAuthFile } from "./auth.ts";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (exp: number) => `${b64({ alg: "none" })}.${b64({ exp })}.sig`;

function authDir(tokens: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "goblin-codex-"));
	const path = join(dir, "auth.json");
	writeFileSync(path, JSON.stringify({ tokens, ...extra }));
	return path;
}

const FUTURE = Math.floor(Date.now() / 1000) + 3600;
const PAST = Math.floor(Date.now() / 1000) - 3600;

describe("codexCredentials — oauth refresh write-back", () => {
	test("an unexpired token is used as-is, no refresh call", async () => {
		const path = authDir({ access_token: jwt(FUTURE), refresh_token: "rt" });
		const auth = await codexCredentials(path, () => {
			throw new Error("fetch must not fire for a fresh token");
		});
		expect(auth.tokens.access_token).toContain(".");
	});

	test("expired token refreshes and the rotated refresh token is persisted", async () => {
		const path = authDir(
			{ access_token: jwt(PAST), refresh_token: "old-rt", account_id: "acc-1" },
			{ last_refresh: "2026-01-01T00:00:00Z", auth_mode: "chatgpt" },
		);
		const seen: { url?: string; body?: string } = {};
		const auth = await codexCredentials(path, async (url, init) => {
			seen.url = String(url);
			seen.body = String(init?.body);
			return new Response(JSON.stringify({ access_token: jwt(FUTURE), refresh_token: "new-rt" }));
		});
		expect(seen.url).toContain("oauth/token");
		expect(JSON.parse(seen.body!)).toMatchObject({
			grant_type: "refresh_token",
			refresh_token: "old-rt",
		});
		expect(auth.tokens.refresh_token).toBe("new-rt");
		const onDisk = JSON.parse(readFileSync(path, "utf8"));
		// The rotated pair must be on disk — a refresh token is single-use,
		// losing it logs the CLI out. Unrelated file fields survive.
		expect(onDisk.tokens.refresh_token).toBe("new-rt");
		expect(onDisk.tokens.account_id).toBe("acc-1");
		expect(onDisk.auth_mode).toBe("chatgpt");
	});

	test("merge re-read of a non-object auth file cannot corrupt the rewrite", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "old-rt" });
		await codexCredentials(path, async () => {
			writeFileSync(path, JSON.stringify(["not", "an", "object"]));
			return new Response(JSON.stringify({ access_token: jwt(FUTURE), refresh_token: "new-rt" }));
		});
		const onDisk = JSON.parse(readFileSync(path, "utf8"));
		expect(onDisk.tokens.refresh_token).toBe("new-rt");
		expect("0" in onDisk).toBe(false);
	});

	test("a failed refresh points at re-login, not a silent retry", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "rt" });
		await expect(
			codexCredentials(path, async () => new Response("nope", { status: 401 })),
		).rejects.toThrow("codex login");
	});

	test("a sign-in server outage is retryable and does not ask for a new login", async () => {
		for (const status of [429, 503]) {
			const path = authDir({ access_token: jwt(PAST), refresh_token: "rt" });
			const error = await codexCredentials(path, async () => new Response("down", { status })).then(
				() => null,
				(err: unknown) => err,
			);
			expect(String(error)).not.toContain("codex login");
			expect(isTransientTurnFailure(error)).toBe(true);
		}
	});

	test("a lost refresh race adopts the sibling's fresh pair instead of demanding re-login", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "rt" });
		const cliFresh = jwt(FUTURE);
		const auth = await codexCredentials(path, async () => {
			// The CLI refreshed the same single-use token and won: its pair
			// is on disk by the time our POST fails with invalid_grant.
			writeFileSync(
				path,
				JSON.stringify({ tokens: { access_token: cliFresh, refresh_token: "cli-rt" } }),
			);
			return new Response("invalid_grant", { status: 400 });
		});
		expect(auth.tokens.access_token).toBe(cliFresh);
		expect(auth.tokens.refresh_token).toBe("cli-rt");
	});

	test("a file unlinked mid-refresh is not resurrected — sign-out wins", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "rt" });
		await expect(
			codexCredentials(path, async () => {
				// signOut unlinks while the refresh POST is in flight — the
				// rotated pair is sacrificed, never written back over it.
				unlinkSync(path);
				return new Response(JSON.stringify({ access_token: jwt(FUTURE), refresh_token: "new-rt" }));
			}),
		).rejects.toThrow("removed during token refresh");
		expect(existsSync(path)).toBe(false);
	});

	test("a fresh pair landing mid-refresh is adopted, not clobbered", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "old-rt" });
		const loginPair = { access_token: jwt(FUTURE), refresh_token: "login-rt" };
		const auth = await codexCredentials(path, async () => {
			// A new sign-in wrote its own pair while our POST was in flight —
			// our tokens derived from the dead pair must not overwrite it.
			writeFileSync(path, JSON.stringify({ tokens: loginPair }));
			return new Response(JSON.stringify({ access_token: jwt(FUTURE), refresh_token: "new-rt" }));
		});
		expect(auth.tokens.refresh_token).toBe("login-rt");
		const onDisk = JSON.parse(readFileSync(path, "utf8"));
		expect(onDisk.tokens.refresh_token).toBe("login-rt");
	});

	test("a corrupt tokens field is replaced by the new pair, never spread into garbage keys", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "old-rt" });
		const auth = await codexCredentials(path, async () => {
			writeFileSync(path, JSON.stringify({ tokens: ["a", "b"], auth_mode: "chatgpt" }));
			return new Response(JSON.stringify({ access_token: jwt(FUTURE), refresh_token: "new-rt" }));
		});
		expect(auth.tokens.refresh_token).toBe("new-rt");
		const onDisk = JSON.parse(readFileSync(path, "utf8")) as {
			tokens: Record<string, unknown>;
			auth_mode?: string;
		};
		expect(Object.keys(onDisk.tokens).sort()).toEqual(["access_token", "refresh_token"]);
		expect(onDisk.auth_mode).toBe("chatgpt");
	});

	test("a merge read that stays unreadable still persists the rotated pair — loudly", async () => {
		const path = authDir(
			{ access_token: jwt(PAST), refresh_token: "old-rt" },
			{ last_refresh: "2026-01-01T00:00:00Z", auth_mode: "chatgpt" },
		);
		// Owner-unreadable from the POST onward: the merge read fails EACCES
		// through all retries. The write must still happen — the refresh
		// token is single-use and losing it logs the CLI out.
		try {
			const auth = await codexCredentials(path, async () => {
				chmodSync(path, 0o000);
				return new Response(JSON.stringify({ access_token: jwt(FUTURE), refresh_token: "new-rt" }));
			});
			expect(auth.tokens.refresh_token).toBe("new-rt");
		} finally {
			chmodSync(path, 0o644);
		}
		const onDisk = JSON.parse(readFileSync(path, "utf8")) as {
			tokens: { refresh_token: string };
			auth_mode?: string;
		};
		expect(onDisk.tokens.refresh_token).toBe("new-rt");
		// Sibling fields drop in this path — that's the warned trade-off,
		// not a silent clobber; the warn line names the file.
		expect(onDisk.auth_mode).toBeUndefined();
	});

	test("missing file says so plainly", async () => {
		await expect(codexCredentials(join(tmpdir(), "no-such-auth.json"))).rejects.toThrow(
			"codex auth file not found",
		);
	});

	test("concurrent callers share one refresh — the token is single-use", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "rt" });
		let fetches = 0;
		let resolveFetch!: (r: Response) => void;
		const gate = new Promise<Response>((r) => {
			resolveFetch = r;
		});
		const p1 = codexCredentials(path, async () => {
			fetches++;
			return gate;
		});
		const p2 = codexCredentials(path, async () => {
			fetches++;
			return gate;
		});
		await Bun.sleep(0); // let both callers reach the inflight check
		resolveFetch(new Response(JSON.stringify({ access_token: jwt(FUTURE), refresh_token: "rt2" })));
		const [a, b] = await Promise.all([p1, p2]);
		// Two overlapping turns must not both POST the single-use token.
		expect(fetches).toBe(1);
		expect(a.tokens.access_token).toBe(b.tokens.access_token);
	});
});

describe("codex sign-in file across refreshes", () => {
	const answer = (body: Record<string, unknown>) => async () => new Response(JSON.stringify(body));

	test("a token about to expire is refreshed before it is sent", async () => {
		const soon = Math.floor(Date.now() / 1000) + 20;
		const path = authDir({ access_token: jwt(soon), refresh_token: "rt" });
		const auth = await codexCredentials(path, answer({ access_token: jwt(FUTURE) }));
		expect(auth.tokens.access_token).toBe(jwt(FUTURE));
	});

	test("the next expiry refreshes again, keeping what the server did not replace", async () => {
		const path = authDir({ access_token: jwt(PAST), refresh_token: "keep", note: "cli-field" });
		let calls = 0;
		const stale = async () => {
			calls += 1;
			return new Response(JSON.stringify({ access_token: jwt(PAST) }));
		};
		await codexCredentials(path, stale);
		await codexCredentials(path, stale);
		expect(calls).toBe(2);
		expect(JSON.parse(readFileSync(path, "utf8")).tokens).toMatchObject({
			refresh_token: "keep",
			note: "cli-field",
		});
	});

	test("a pinned file wins, then goblin's own sign-in, then the CLI's", () => {
		useHome("goblin-codex-home-");
		expect(resolveCodexAuthFile("~/pinned.json")).toEqual({
			path: join(homedir(), "pinned.json"),
			source: "custom",
		});
		expect(resolveCodexAuthFile().source).toBe("codex-cli");
		mkdirSync(join(paths.codexAuth(), ".."), { recursive: true });
		writeFileSync(paths.codexAuth(), "{}");
		expect(resolveCodexAuthFile()).toEqual({ path: paths.codexAuth(), source: "goblin" });
	});
});
