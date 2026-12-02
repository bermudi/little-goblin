import type { AuthStore } from "./auth.ts";
import type { ConfigRef } from "./config.ts";
import { makeGwsReader } from "./mail-gws.ts";
import { makeGmailMcpSender, type GmailMcpSender } from "./mail-mcp.ts";
import { makeSender } from "./mail.ts";

export function wireMailAuthority({ configRef, auth }: {
	configRef: ConfigRef;
	auth: AuthStore;
}) {
	let mcp: { key: string; sender: GmailMcpSender } | null = null;
	return {
		poller: () => configRef.current.mail ? makeGwsReader() : null,
		sender: () => {
			const mail = configRef.current.mail;
			return mail === undefined ? null : makeSender({ auth, ...mail });
		},
		mcpSender: () => {
			const mail = configRef.current.mail;
			if (mail === undefined) {
				mcp = null;
				return null;
			}
			const key = JSON.stringify([mail.clientId, mail.clientSecretAuth, mail.sendAuth]);
			if (mcp?.key !== key) mcp = { key, sender: makeGmailMcpSender({ auth, ...mail }) };
			return mcp.sender;
		},
	};
}
