import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { z } from "zod";
import type { MailboxConfig } from "./config-schema.ts";
import { log } from "./log.ts";
import { AmbiguousSendError } from "./mail.ts";
import { MailboxError, connectionFault } from "./mailbox-fault.ts";
import { senderIdentity } from './mailbox.ts';
import type { MailboxSender } from './mailbox.ts';
import { after } from "./timing.ts";

const rejection = z.object({
	command: z.enum(["MAIL FROM", "RCPT TO", "DATA"]),
	response: z.string().regex(/^[45]\d\d(?:[ -]|$)/),
});
const refused = { "MAIL FROM": "the sender address", "RCPT TO": "a recipient address", DATA: "the message" } as const;
const delivery = z.object({
	response: z.string().regex(/^250(?:[ -]|$)/),
	accepted: z.array(z.string()).min(1),
	rejected: z.array(z.string()),
});

export function makeSmtpMailbox(config: MailboxConfig, password: () => Promise<string>): MailboxSender {
	return {
		id: senderIdentity(config),
		address: config.address,
		async send(draft, authorize) {
			const from = config.address;
			const secure = config.smtp.encryption === "tls";
			let pass: string;
			const id = `<${randomUUID()}@${from.slice(from.lastIndexOf("@") + 1)}>`;
			let message: Buffer;
			try {
				pass = await password();
				message = await new MailComposer({
					from,
					to: draft.to,
					cc: draft.cc,
					subject: draft.subject,
					text: draft.body,
					messageId: id,
					disableFileAccess: true,
					disableUrlAccess: true,
				}).compile().build();
			} catch {
				log.warn("SMTP key or message could not be prepared", { cause: "local" });
				throw new Error("SMTP could not load the key or prepare the message");
			}
			const smtp = new SMTPConnection({
				host: config.smtp.host,
				port: config.smtp.port,
				secure,
				requireTLS: !secure,
				opportunisticTLS: false,
				tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
				logger: false,
				debug: false,
				connectionTimeout: 15_000,
				greetingTimeout: 15_000,
				socketTimeout: 30_000,
				dnsTimeout: 15_000,
			});
			const { promise: dropped, resolve: drop } = Promise.withResolvers<void>();
			smtp.on("end", drop);
			let failure: Error | undefined;
			smtp.on("error", (err: Error) => {
				failure = err;
				drop();
			});
			const timeout = after(60_000, "SMTP submission timeout", () => {
				failure ??= new MailboxError("SMTP submission timed out", "timeout");
				drop();
			});
			async function step<T>(operation: (resolve: (value: T) => void, reject: (error: unknown) => void) => void): Promise<T> {
				return Promise.race([
					new Promise<T>(operation),
					dropped.then(() => { throw failure ?? new MailboxError("SMTP connection lost", "network"); }),
				]);
			}
			try {
				try {
					await step<void>((resolve, reject) => smtp.connect((err) => err ? reject(err) : resolve()));
					if (!smtp.secure) throw new MailboxError("TLS is required", "tls");
					await step<void>((resolve, reject) => smtp.login({ user: config.login, pass }, (err) => err ? reject(err) : resolve()));
					if (!smtp.authenticated) throw new MailboxError("SMTP authentication is required", "auth");
				} catch (err) {
					log.warn("SMTP connection or login failed before sending", { cause: connectionFault(err) });
					throw new Error("SMTP TLS connection or login failed before sending");
				}
				log.info("SMTP connection authenticated");
				authorize();
				let reply: unknown;
				try {
					reply = await step<unknown>((resolve, reject) =>
						smtp.send({ from, to: [...draft.to, ...(draft.cc ?? [])], size: message.length }, message,
							(err, info) => err ? reject(err) : resolve(info)));
				} catch (err) {
					const answer = rejection.safeParse(err);
					if (answer.success) {
						const { command, response } = answer.data;
						throw new Error(`SMTP server refused ${refused[command]} (code ${response.slice(0, 3)})`);
					}
					log.warn("SMTP delivery could not be confirmed", { cause: connectionFault(err) });
					throw new AmbiguousSendError("SMTP delivery could not be confirmed", undefined);
				}
				const result = delivery.safeParse(reply);
				if (!result.success) throw new AmbiguousSendError("SMTP delivery could not be confirmed", undefined);
				if (result.data.rejected.length > 0) {
					throw new AmbiguousSendError("SMTP accepted the message for some, but not all, recipients", undefined);
				}
				return { kind: "sent", id };
			} finally {
				timeout.cancel();
				try {
					smtp.close();
				} catch {
					log.warn("SMTP connection cleanup failed");
				}
			}
		},
	};
}
