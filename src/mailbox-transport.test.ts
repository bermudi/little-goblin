import { expect, test } from "bun:test";
import type { MailboxConfig } from "./config-schema.ts";
import { makeImapMailbox } from "./mailbox-imap.ts";
import { makeSmtpMailbox } from "./mailbox-smtp.ts";

test("both mail transports refuse plaintext before authentication or SMTP authorization", async () => {
	const imapCommands: string[] = [];
	const smtpCommands: string[] = [];
	const imap = Bun.listen({
		hostname: "127.0.0.1", port: 0,
		socket: {
			open(socket) { socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] fixture has no TLS\r\n"); },
			data(_socket, wire) { imapCommands.push(wire.toString()); },
		},
	});
	const smtp = Bun.listen({
		hostname: "127.0.0.1", port: 0,
		socket: {
			open(socket) { socket.write("220 fixture SMTP\r\n"); },
			data(socket, wire) {
				const line = wire.toString().trim();
				smtpCommands.push(line);
				if (line.startsWith("EHLO")) socket.write("250-localhost\r\n250 AUTH PLAIN\r\n");
				else socket.write("454 4.7.0 TLS not available\r\n");
			},
		},
	});
	const cfg: MailboxConfig = {
		address: "goblin@example.test",
		login: "goblin@example.test",
		passwordAuth: "fixture",
		imap: { host: "127.0.0.1", port: imap.port, encryption: "starttls" },
		smtp: { host: "127.0.0.1", port: smtp.port, encryption: "starttls" },
	};
	const password = async () => "fixture-only";
	let authorized = 0;
	try {
		await expect(makeImapMailbox(cfg, password).open()).rejects.toThrow("IMAP TLS");
		await expect(makeSmtpMailbox(cfg, password).send({
			to: ["recipient@example.test"], subject: "test", body: "fixture body",
		}, () => authorized++)).rejects.toThrow("before sending");
		expect(imapCommands.join("\n")).not.toMatch(/AUTHENTICATE| LOGIN |EXAMINE/i);
		expect(smtpCommands.at(-1)).toBe("STARTTLS");
		expect(smtpCommands.join("\n")).not.toMatch(/^AUTH |MAIL FROM|DATA/m);
		expect(authorized).toBe(0);
	} finally {
		imap.stop(true);
		smtp.stop(true);
	}
});
