import { z } from "zod";
import type { AuthStore } from "./auth.ts";
import { ProviderError, readJson } from "./agent/tools/web.ts";
import { log } from "./log.ts";

export interface MailOAuthDeps {
	auth: AuthStore;
	clientId: string;
	clientSecretAuth: string;
	sendAuth: string;
	oauthBase?: string;
}

const tokenResponse = z.object({ access_token: z.string().min(1) });

export async function mintMailAccessToken(deps: MailOAuthDeps, credentials?: readonly [string, string]): Promise<string> {
	const [clientSecret, refreshToken] = credentials ?? await Promise.all([
		deps.auth.resolve(deps.clientSecretAuth),
		deps.auth.resolve(deps.sendAuth),
	] as const);
	const started = performance.now();
	let res: Response;
	try {
		res = await fetch(`${deps.oauthBase ?? "https://oauth2.googleapis.com"}/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				client_id: deps.clientId,
				client_secret: clientSecret,
				refresh_token: refreshToken,
				grant_type: "refresh_token",
			}),
			redirect: "error",
			signal: AbortSignal.timeout(15_000),
		});
	} catch {
		throw new ProviderError("gmail-oauth", "token request failed");
	}
	if (!res.ok) {
		log.warn("gmail oauth mint rejected", { status: res.status, ms: Math.round(performance.now() - started) });
		await res.body?.cancel().catch(() => {});
		const refused = res.status === 400 || res.status === 401;
		throw new ProviderError("gmail-oauth", refused
			? `Google refused the sign-in (HTTP ${res.status}) — authorize the send account again (design/mail.md)`
			: `HTTP ${res.status}`, res.status);
	}
	let data: unknown;
	try {
		({ data } = await readJson("gmail-oauth", res));
	} catch {
		throw new ProviderError("gmail-oauth", "token response could not be read");
	}
	const parsed = tokenResponse.safeParse(data);
	if (!parsed.success)
		throw new ProviderError("gmail-oauth", "token response carried no access_token");
	log.debug("gmail oauth mint", { ms: Math.round(performance.now() - started) });
	return parsed.data.access_token;
}
