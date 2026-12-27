import { isObject } from "./narrow.ts";

export type MailboxFault = "auth" | "tls" | "timeout" | "network" | "server" | "local";

export const FAULT_HINTS: Record<MailboxFault, string> = {
	auth: "the server refused the login; check the login and password record",
	tls: "the secure connection failed; check the host, port and encryption settings",
	timeout: "the server did not answer in time; retry later",
	network: "the server could not be reached or dropped the connection; check the host and network, then retry",
	server: "the server refused the request or gave an unexpected answer; retry later",
	local: "the fault is inside Goblin, not the mailbox settings; check Goblin's log",
};

export class MailboxError extends Error {
	constructor(message: string, readonly fault: MailboxFault) {
		super(message);
		this.name = "MailboxError";
	}
}

export function mailboxFault(err: unknown): MailboxFault {
	return err instanceof MailboxError ? err.fault : "local";
}

export function localFault(err: unknown): { code?: string } {
	if (err instanceof MailboxError || !isObject(err)) return {};
	const code = err["code"];
	return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? { code } : {};
}

const TIMEOUT = /^(?:ETIMEDOUT|ETIMEOUT|CONNECT_TIMEOUT|GREETING_TIMEOUT|UPGRADE_TIMEOUT)$/;
const TLS = /^(?:ETLS|EPROTO|STARTTLS_INJECTION|HOSTNAME_MISMATCH|INVALID_CA|(?:ERR_TLS|ERR_SSL|ERR_OSSL|CERT|CRL|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED|UNKNOWN_CERTIFICATE)_\w+)$/;
const NETWORK = /^(?:NoConnection|EConnectionClosed|StateLogout|ClosedAfterConnectText|ClosedAfterConnectTLS|ECONNECTION|ESOCKET|EDNS|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EAI_FAIL|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|EPIPE)$/;

export function connectionFault(err: unknown): MailboxFault {
	if (err instanceof MailboxError) return err.fault;
	if (!isObject(err)) return "server";
	const codes = [err["code"], err["originalCode"]].filter((code) => typeof code === "string");
	const has = (pattern: RegExp) => codes.some((code) => pattern.test(code));
	if (err["authenticationFailed"] === true || codes.includes("EAUTH")) return "auth";
	if (has(TIMEOUT)) return "timeout";
	if (err["tlsFailed"] === true || has(TLS)) return "tls";
	return has(NETWORK) ? "network" : "server";
}
