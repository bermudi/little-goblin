// The auth file is read fresh per call so the CLI's own refreshes
// propagate. Refresh tokens rotate — a refreshed pair must be written
// back or the CLI's login is invalidated.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { paths } from "../../home-layout.ts";
import { durableWriteFile } from "../../durable.ts";
import { log } from "../../log.ts";
import { sleep } from "../../timing.ts";
import { isErrno } from "../../errno.ts";
import { isObject } from "../../narrow.ts";
import { ProviderError } from "../provider-errors.ts";

const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
// Codex CLI's public OAuth client id — published in the CLI source and
// reused by the in-app device-code sign-in.
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
// Refresh a token this far ahead of its JWT exp — clock skew plus the
// duration of one request is comfortably covered.
const EXPIRY_MARGIN_S = 60;

// Injectable for tests — narrower than `typeof fetch`, which in Bun
// carries extra members (preconnect) a fake can't satisfy.
export type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

const authFileSchema = z.object({
	tokens: z.object({
		access_token: z.string().min(1),
		refresh_token: z.string().min(1).optional(),
		account_id: z.string().min(1).optional(),
	}),
});

const refreshResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	id_token: z.string().min(1).optional(),
});

export type CodexAuthFile = z.infer<typeof authFileSchema>;

// ENOENT gets a pointed "run codex login" — the file is the only credential source.
function readAuthFile(path: string): CodexAuthFile {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (err) {
		if (isErrno(err) && err.code === "ENOENT") {
			throw new Error(`codex auth file not found at ${path} — run \`codex login\` first`);
		}
		throw err;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`${path}: not valid JSON — re-run \`codex login\``);
	}
	const result = authFileSchema.safeParse(parsed);
	if (!result.success) {
		throw new Error(`${path}: no usable tokens — re-run \`codex login\``);
	}
	return result.data;
}

// JWT exp claim without verification — it's our own credential's lifetime,
// not an authenticity check. Non-JWT tokens count as unexpired.
function tokenExpiryS(token: string): number | null {
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	try {
		// oxlint-disable-next-line typescript/no-non-null-assertion -- parts.length === 3 was checked above
		const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
		return isObject(payload) && typeof payload.exp === "number" ? payload.exp : null;
	} catch {
		return null;
	}
}

// Refresh tokens are single-use — two callers POSTing the same one
// concurrently loses one to invalid_grant and a false "run codex login".
// Single-flight per auth file; concurrent conversations share it.
const refreshInflight = new Map<string, Promise<CodexAuthFile>>();

function expired(token: string): boolean {
	const exp = tokenExpiryS(token);
	return exp !== null && exp - Date.now() / 1000 <= EXPIRY_MARGIN_S;
}

export async function codexCredentials(
	path: string,
	fetchImpl: FetchLike = fetch,
): Promise<CodexAuthFile> {
	const auth = readAuthFile(path);
	if (!expired(auth.tokens.access_token)) return auth;
	let p = refreshInflight.get(path);
	if (!p) {
		// The flight is shared — no caller's abort signal may reach it,
		// or one turn's /stop fails every waiter's refresh.
		p = refreshAuth(path, fetchImpl).finally(() => {
			refreshInflight.delete(path);
		});
		refreshInflight.set(path, p);
	}
	return p;
}

async function refreshAuth(path: string, fetchImpl: FetchLike): Promise<CodexAuthFile> {
	// Re-read inside the flight — a sibling refresh (ours or the CLI's)
	// may already have rotated the pair while this caller queued.
	const auth = readAuthFile(path);
	if (!expired(auth.tokens.access_token)) return auth;
	if (!auth.tokens.refresh_token) {
		throw new Error(`${path}: access token expired and no refresh_token — run \`codex login\``);
	}
	const res = await fetchImpl(OAUTH_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_id: OAUTH_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: auth.tokens.refresh_token,
		}),
		// Hard deadline only — a wedged auth host must not park every
		// caller sharing this flight past the OS tcp timeout.
		signal: AbortSignal.timeout(30_000),
	});
	if (!res.ok) {
		// A 400 here is often a lost race, not a dead login: the codex CLI
		// (or any sibling) consumed the same single-use refresh token and
		// already wrote a fresh pair. Adopt it instead of demanding a
		// re-login that would fix nothing.
		try {
			const raced = readAuthFile(path);
			if (!expired(raced.tokens.access_token)) {
				log.info("codex refresh lost a race — adopted the sibling's fresh tokens", {
					authFile: path,
				});
				return raced;
			}
		} catch {
			// Unreadable now — the refresh failure below is the honest error.
		}
		if (res.status === 429 || res.status >= 500) {
			throw new ProviderError(
				`codex token refresh failed: HTTP ${res.status} — the sign-in server is unavailable, try again`,
				{ status: res.status },
			);
		}
		throw new Error(
			`codex token refresh failed: HTTP ${res.status} — run \`codex login\` to re-authenticate`,
		);
	}
	const refreshed = refreshResponseSchema.parse(await res.json());
	let existing: Record<string, unknown> = {};
	// The merge read must survive a transient failure or a concurrent
	// non-atomic writer: retry briefly. Still missing after the retries
	// means the file was unlinked mid-refresh (sign-out) — the rotated
	// pair is sacrificed rather than resurrecting credentials the
	// operator just removed. Any other still-failing read → write anyway
	// (the new refresh token is single-use; losing it logs the CLI out),
	// but warn — sibling fields would drop out of the file.
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			const record = z.looseObject({}).safeParse(parsed);
			if (!record.success) {
				throw new Error(
					`codex auth file is not a JSON object — ${z.prettifyError(record.error)}`,
				);
			}
			existing = record.data;
			break;
		} catch (err) {
			if (attempt === 2) {
				if (isErrno(err) && err.code === "ENOENT") {
					throw new Error(`${path}: auth file removed during token refresh — sign in again`);
				}
				log.warn("codex auth re-read failed — writing tokens without sibling fields", err, {
					authFile: path,
				});
			} else {
				await sleep(50);
			}
		}
	}
	// The pair this refresh derived from must still be the file's pair: a
	// different refresh_token means a sibling rotated it or a fresh login
	// landed while the POST was in flight — adopt the live pair instead
	// of clobbering it with tokens derived from dead state.
	const live = authFileSchema.safeParse(existing);
	if (live.success && live.data.tokens.refresh_token !== auth.tokens.refresh_token) {
		log.info("codex auth file changed mid-refresh — adopted the live pair", { authFile: path });
		return live.data;
	}
	const tokens = {
		...auth.tokens,
		access_token: refreshed.access_token,
		refresh_token: refreshed.refresh_token ?? auth.tokens.refresh_token,
		...(refreshed.id_token ? { id_token: refreshed.id_token } : {}),
	};
	durableWriteFile(
		path,
		JSON.stringify(
			{
				...existing,
				tokens: {
					...(isObject(existing.tokens) && !Array.isArray(existing.tokens) ? existing.tokens : undefined),
					...tokens,
				},
				last_refresh: new Date().toISOString(),
			},
			null,
			2,
		) + "\n",
		// Live OAuth credentials — match the CLI's file mode on recreate.
		0o600,
	);
	log.info("codex oauth token refreshed", { authFile: path });
	return { tokens };
}

export function defaultCodexAuthFile(): string {
	return join(homedir(), ".codex", "auth.json");
}

// "~/…" means the operator's home — the mini app's own placeholder uses it.
export function expandHome(p: string): string {
	return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

// Which auth file a codex provider reads: an explicit authFile wins,
// then goblin's own file from in-app sign-in, then the codex CLI's —
// prod keeps working on the CLI file until the operator signs in once.
export function resolveCodexAuthFile(authFile?: string): {
	path: string;
	source: "custom" | "goblin" | "codex-cli";
} {
	if (authFile !== undefined) return { path: expandHome(authFile), source: "custom" };
	const goblin = paths.codexAuth();
	if (existsSync(goblin)) return { path: goblin, source: "goblin" };
	return { path: defaultCodexAuthFile(), source: "codex-cli" };
}
