import { ImapFlow } from 'imapflow';
import type { FetchMessageObject, MessageAddressObject, MessageStructureObject } from 'imapflow';
import { breakBlocks, parseHtmlDocument } from "./linkedom.ts";
import { z } from "zod";
import type { MailboxConfig } from "./config-schema.ts";
import { log } from "./log.ts";
import { MailboxError, connectionFault } from "./mailbox-fault.ts";
import type { MailboxFault } from "./mailbox-fault.ts";
import { inboxIdentity, mailboxHash, uidSchema, validitySchema } from './mailbox.ts';
import type { Inbox, MailboxMessage, MailboxReader } from './mailbox.ts';

const META = { envelope: true, internalDate: true, size: true } as const;
const MAX_TEXT_BYTES = 16_000;
const MAX_HTML_BYTES = 1_000_000;
const addressListSchema = z.array(z.object({ name: z.string().optional(), address: z.string().optional() })).optional();
const headersSchema = z.object({
	uid: uidSchema,
	size: z.number().int().nonnegative(),
	internalDate: z.union([z.date(), z.string()]),
	envelope: z.object({
		messageId: z.string().optional(),
		from: addressListSchema,
		to: addressListSchema,
		cc: addressListSchema,
		subject: z.string().optional(),
		date: z.union([z.date(), z.string()]).optional(),
	}).default({}),
});

function addresses(value: MessageAddressObject[] | undefined): string {
	return value?.map(({ name, address }) => [name, address].filter(Boolean).join(" ")).join(", ") ?? "";
}

function metadata(message: FetchMessageObject): MailboxMessage {
	const fields = headersSchema.parse(message);
	const { envelope } = fields;
	const arrivedAt = new Date(fields.internalDate).toISOString();
	const from = addresses(envelope.from);
	const subject = envelope.subject ?? "";
	const date = envelope.date instanceof Date ? envelope.date.toISOString() : envelope.date ?? "";
	const identity = mailboxHash([envelope.messageId?.trim() || null, from, date, subject, fields.size]);
	return {
		uid: fields.uid,
		identity,
		arrivedAt,
		from,
		to: addresses(envelope.to),
		cc: addresses(envelope.cc),
		subject,
		date,
	};
}

function textParts(node: MessageStructureObject): Array<{ part: string; type: string }> {
	if (node.disposition?.toLowerCase() === "attachment" || node.dispositionParameters?.["filename"]
		|| node.parameters?.["name"] || node.type.startsWith("message/")) return [];
	if (node.type.startsWith("multipart/")) return node.childNodes?.flatMap(textParts) ?? [];
	return ["text/plain", "text/html"].includes(node.type)
		? [{ part: node.part ?? "1", type: node.type }]
		: [];
}

function htmlText(body: string): string {
	const spaced = breakBlocks(body.replace(/\r?\n/g, " "));
	const document = parseHtmlDocument(`<html><body>${spaced}</body></html>`);
	for (const node of document.querySelectorAll("script, style, template, head")) node.remove();
	return (document.body.textContent ?? "").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function inlineText(type: string, body: string) {
	const html = type === "text/html";
	const text = html ? htmlText(body) : body;
	const bytes = Buffer.from(text);
	const cut = html && bytes.length > MAX_TEXT_BYTES;
	const kept = cut ? bytes.subarray(0, MAX_TEXT_BYTES).toString() : text;
	const truncated = cut || Buffer.byteLength(body) >= (html ? MAX_HTML_BYTES : MAX_TEXT_BYTES);
	return truncated ? `${kept.replace(/\uFFFD+$/, "")}\n[body truncated]` : kept;
}

async function attempt<T>(stage: string, work: () => Promise<T>, fault?: MailboxFault): Promise<T> {
	try {
		return await work();
	} catch (err) {
		throw new MailboxError(`IMAP ${stage} failed`, fault ?? connectionFault(err));
	}
}

export function makeImapMailbox(config: MailboxConfig, password: () => Promise<string>): MailboxReader {
	return {
		id: inboxIdentity(config),
		address: config.address,
		async open(signal, onArrival) {
			const pass = await attempt("local key lookup", password, "local");
			signal?.throwIfAborted();
			const secure = config.imap.encryption === "tls";
			const client = new ImapFlow({
				host: config.imap.host,
				port: config.imap.port,
				secure,
				doSTARTTLS: !secure,
				tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
				auth: { user: config.login, pass },
				logger: false,
				logRaw: false,
				disableAutoIdle: onArrival === undefined,
				maxIdleTime: 25 * 60_000,
				connectionTimeout: 15_000,
				greetingTimeout: 15_000,
				socketTimeout: onArrival === undefined ? 30_000 : 7 * 60_000,
			});
			const { promise: closed, resolve } = Promise.withResolvers<void>();
			const close = () => client.close();
			client.on("close", () => {
				signal?.removeEventListener("abort", close);
				resolve();
			});
			client.on("error", (err: unknown) => {
				log.warn("IMAP connection failed", { cause: connectionFault(err) });
				close();
			});
			if (onArrival !== undefined) client.on("exists", onArrival);
			signal?.addEventListener("abort", close, { once: true });
			try {
				await attempt("TLS connection or authentication", () => client.connect());
				if (!client.secureConnection) throw new MailboxError("IMAP refused: TLS is required", "tls");
				if (onArrival !== undefined && !client.capabilities.has("IDLE")) {
					log.warn("IMAP server does not support IDLE; catch-up polling remains active");
				}
				const mailbox = await attempt("EXAMINE INBOX", () => client.mailboxOpen("INBOX", { readOnly: true }));
				const validity = validitySchema.parse(mailbox.uidValidity?.toString());
				const uidNext = uidSchema.safeParse(mailbox.uidNext).data ?? null;
				const inbox: Inbox = {
					validity,
					uidNext,
					closed,
					close,
					uids: ({ after, from, subject }) => attempt("UID search", async () => {
						if (after === 0xffffffff) return [];
						const found = await client.search({
							...(after === undefined || after === 0 ? {} : { uid: `${after + 1}:*` }),
							...(from === undefined ? {} : { from }),
							...(subject === undefined ? {} : { subject }),
							...(from === undefined && subject === undefined && !after ? { all: true } : {}),
						}, { uid: true });
						if (found === false) throw new Error("UID search rejected");
						return [...new Set(z.array(uidSchema).parse(found))].filter((uid) => uid > (after ?? 0)).sort((a, b) => a - b);
					}),
					headers: (uids) => attempt("message headers", async () => uids.length === 0 ? [] :
						(await client.fetchAll(uids, META, { uid: true })).map(metadata)),
					read: (uid) => attempt("message text", async () => {
						const row = await client.fetchOne(String(uid), { ...META, bodyStructure: true }, { uid: true });
						if (!row) return null;
						const headers = metadata(row);
						const parts = row.bodyStructure ? textParts(row.bodyStructure) : [];
						const part = parts.find((entry) => entry.type === "text/plain") ?? parts[0];
						if (part === undefined) return { headers, text: "(No inline text body.)" };
						const maxBytes = part.type === "text/html" ? MAX_HTML_BYTES : MAX_TEXT_BYTES;
						const { content } = await client.download(String(uid), part.part, { uid: true, maxBytes });
						if (content === undefined) return null;
						return { headers, text: inlineText(part.type, await new Response(content).text()) };
					}),
				};
				log.info("IMAP INBOX opened read-only", { idle: onArrival !== undefined, validity, uidNext });
				return inbox;
			} catch (err) {
				close();
				if (err instanceof MailboxError) throw err;
				throw new MailboxError("IMAP returned invalid INBOX metadata", "server");
			}
		},
	};
}
