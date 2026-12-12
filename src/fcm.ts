import { importPKCS8, SignJWT } from "jose";
import { z } from "zod";
import type { AuthStore } from "./auth.ts";
import { errorKind, log } from "./log.ts";

export const FCM_SERVICE_ACCOUNT = "goblin-fcm-service-account";
const PROJECT = "little-goblin";
const PACKAGE = "dev.bermudi.little_goblin";
const OAUTH_URL = "https://oauth2.googleapis.com/token";
const SEND_URL = `https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`;
const TIMEOUT_MS = 10_000;

const serviceAccount = z.object({
	type: z.literal("service_account"),
	project_id: z.literal(PROJECT),
	client_email: z.email(),
	private_key: z.string().min(1),
	private_key_id: z.string().min(1).optional(),
});
const oauthResponse = z.object({
	access_token: z.string().min(1),
	expires_in: z.number().int().positive(),
});
const sendError = z.object({
	error: z.object({
		details: z
			.array(z.object({ "@type": z.string(), errorCode: z.string().optional() }))
			.optional(),
	}),
});

export interface FcmMessage {
	title: string;
	body: string;
	url: string;
	tag: string;
	installationId: string;
}

export interface FcmSender {
	configured(): boolean;
	send(
		currentToken: () => string | null,
		message: FcmMessage,
		ttl: number,
	): Promise<"sent" | "gone" | "skipped" | "retry">;
}

export function createFcmSender(
	auth: Pick<AuthStore, "has" | "resolve">,
	fetcher: typeof fetch = fetch,
	now = Date.now,
): FcmSender {
	const configured = () => auth.has(FCM_SERVICE_ACCOUNT);
	if (!configured()) log.info("FCM sending is off — no service account configured");
	let cached: { token: string; expires: number } | undefined;
	let pending: Promise<string | null> | undefined;

	async function exchange(): Promise<string | null> {
		let assertion: string;
		let stage = "resolve";
		try {
			const secret = await auth.resolve(FCM_SERVICE_ACCOUNT);
			stage = "parse";
			const parsed = serviceAccount.safeParse(JSON.parse(secret));
			if (!parsed.success) {
				log.warn("FCM send skipped — service account is invalid", {
					fields: [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))],
				});
				return null;
			}
			const credentials = parsed.data;
			stage = "sign";
			const issued = Math.floor(now() / 1000);
			assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/firebase.messaging" })
				.setProtectedHeader({
					alg: "RS256",
					typ: "JWT",
					...(credentials.private_key_id === undefined ? {} : { kid: credentials.private_key_id }),
				})
				.setIssuer(credentials.client_email)
				.setAudience(OAUTH_URL)
				.setIssuedAt(issued)
				.setExpirationTime(issued + 3600)
				.sign(await importPKCS8(credentials.private_key, "RS256"));
		} catch (err) {
			log.warn("FCM send skipped — service account could not be resolved or used", {
				stage,
				...errorKind(err),
			});
			return null;
		}
		try {
			const res = await fetcher(OAUTH_URL, {
				method: "POST",
				body: new URLSearchParams({
					grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
					assertion,
				}),
				redirect: "error",
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (!res.ok) {
				await res.body?.cancel();
				log.warn("FCM OAuth rejected the service account assertion", { status: res.status });
				return null;
			}
			const data = oauthResponse.parse(await res.json());
			cached = { token: data.access_token, expires: now() + data.expires_in * 1000 };
			return cached.token;
		} catch (err) {
			log.warn("FCM OAuth exchange failed", errorKind(err));
			return null;
		}
	}

	return {
		configured,
		async send(currentToken, message, ttl) {
			if (!configured() || currentToken() === null) return "skipped";
			const bearer =
				cached !== undefined && cached.expires - now() > 60_000
					? cached.token
					: await (pending ??= exchange().finally(() => {
							pending = undefined;
						}));
			if (bearer === null) return "retry";
			const token = currentToken();
			if (token === null || !configured()) return "skipped";
			const { title, body, url, tag, installationId } = message;
			try {
				const res = await fetcher(SEND_URL, {
					method: "POST",
					headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
					body: JSON.stringify({
						message: {
							token,
							data: { title, body, url, tag, installationId },
							android: { priority: "HIGH", ttl: `${ttl}s`, restricted_package_name: PACKAGE },
						},
					}),
					redirect: "error",
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});
				if (res.ok || res.status === 404) {
					await res.body?.cancel();
					return res.ok ? "sent" : "gone";
				}
				if (res.status === 400) {
					const parsed = sendError.safeParse(await res.json().catch(() => null));
					if (
						parsed.success &&
						parsed.data.error.details?.some(
							(detail) =>
								detail["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
								detail.errorCode === "INVALID_ARGUMENT",
						)
					) {
						return "gone";
					}
				} else {
					await res.body?.cancel();
				}
				if (res.status === 401 && cached?.token === bearer) cached = undefined;
				log.warn("FCM send rejected", { status: res.status });
				return "retry";
			} catch (err) {
				log.warn("FCM send request failed", errorKind(err));
				return "retry";
			}
		},
	};
}
