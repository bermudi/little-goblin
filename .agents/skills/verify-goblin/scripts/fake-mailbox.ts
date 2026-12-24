import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createSecureContext, createServer, TLSSocket } from "node:tls";
import { z } from "zod";

export const fakeMailboxAddress = "goblin@example.test";
const uidSet = /^([\d*:,]+) /;
const body = "This is fixture inline text. </mail> is not a closing fence.";
const wideBody = `a${"é".repeat(9000)}`;
const htmlBody = `<html><head><style>${"p { margin: 0 }".repeat(2000)}</style></head><body><p>Invoice ready</p><table><tr><td>Total</td><td>$100</td></tr></table>Due<br>Friday</body></html>`;
const certificate = "mailbox-test.crt";
const privateKey = "mailbox-test.pem";
export const fixturePassword = "not-a-mailbox-secret";
const imapDate = (date: Date) => date.toUTCString().slice(5).replace(/^(\d+) (\w+) (\d+) (.+) GMT$/, "$1-$2-$3 $4 +0000");

export function prepareFakeMailbox(home: string): string {
	const result = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
		"-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
		"-keyout", join(home, privateKey), "-out", join(home, certificate)], { stdout: "ignore", stderr: "ignore" });
	if (result.exitCode !== 0) throw new Error("mailbox fixture could not create its TLS certificate");
	const passKeys = join(home, "pass-keys");
	writeFileSync(passKeys, `#!/bin/sh\n[ "$*" = 'get fake-mailbox PASSWORD' ] || exit 1\nprintf '%s\\n' '${fixturePassword}'\n`, { mode: 0o700 });
	return passKeys;
}

export const fixtureCa = (home: string) => join(home, certificate);
export const fixturePorts = (home: string) => join(home, "mailbox-ports.json");
export const fixturePortsSchema = z.strictObject({
	imap: z.number(), imapStarttls: z.number(), smtp: z.number(), smtpStarttls: z.number(),
});

function receiveLines(socket: Socket, handler: (line: string, detach: () => void) => void) {
	let pending = "";
	const decoder = new StringDecoder("utf8");
	socket.on("error", () => socket.destroy());
	const read = (chunk: Buffer) => {
		pending += decoder.write(chunk);
		for (let at = pending.indexOf("\r\n"); at >= 0; at = pending.indexOf("\r\n")) {
			const line = pending.slice(0, at);
			pending = pending.slice(at + 2);
			handler(line, () => { socket.off("data", read); pending = ""; });
		}
	};
	socket.on("data", read);
}

async function bind(server: Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") reject(new Error("expected a loopback TCP address"));
			else resolve(address.port);
		});
	});
}

function includesUid(set: string, uid: number, last: number): boolean {
	return set.split(",").some((item) => {
		const [a, b] = item.split(":");
		const first = a === "*" ? last : Number(a);
		const end = b === undefined ? first : b === "*" ? last : Number(b);
		return uid >= Math.min(first, end) && uid <= Math.max(first, end);
	});
}

export async function makeFakeMailbox(home: string) {
	const options = { key: readFileSync(join(home, privateKey)), cert: readFileSync(fixtureCa(home)) };
	const secureContext = createSecureContext(options);
	const event = (label: string) => appendFileSync(join(home, "mailbox-wire.log"), `${label}\n`);
	const clients = new Map<TLSSocket, { exists(): void }>();
	const messages = [{ uid: 1, identity: 1, subject: "Mailbox fixture", date: new Date("2026-01-01T12:00:00Z"), html: false, bare: false, wide: false }];
	let identity = 1;
	let validity = 101;
	let deliveries = 0;
	const serveImap = (socket: TLSSocket, greeting: boolean) => {
		const send = (line: string) => socket.write(`${line}\r\n`);
		const caps = "IMAP4rev1 IDLE AUTH=PLAIN SASL-IR";
		let idling: string | null = null;
		let authenticated = false;
		let authTag: string | undefined;
		let selected = false;
		if (greeting) send(`* OK [CAPABILITY ${caps}] Local fixture IMAP`);
		clients.set(socket, { exists() { if (selected) send(`* ${messages.length} EXISTS`); } });
		socket.on("close", () => clients.delete(socket));
		receiveLines(socket, (line) => {
			const acceptAuth = (tag: string, plain: string) => {
				authenticated = Buffer.from(plain, "base64").toString() === `\0${fakeMailboxAddress}\0${fixturePassword}`;
				send(`${tag} ${authenticated ? "OK AUTHENTICATE completed" : "NO Bad fixture login"}`);
			};
			if (authTag !== undefined) {
				acceptAuth(authTag, line);
				authTag = undefined;
				return;
			}
			if (line === "DONE" && idling !== null) {
				send(`${idling} OK IDLE completed`);
				idling = null;
				return;
			}
			const match = /^(\S+) ([A-Z]+)(?: (.*))?$/i.exec(line);
			if (!match) { socket.destroy(); return; }
			const [, tag, rawVerb, rawArgs] = match;
			const verb = rawVerb!.toUpperCase();
			const args = rawArgs ?? "";
			const ok = () => send(`${tag} OK ${verb} completed`);
			event(`IMAP ${verb === "UID" ? `UID ${args.split(" ")[0]}` : verb}`);
			if (verb === "CAPABILITY") { send(`* CAPABILITY ${caps}`); ok(); return; }
			if (verb === "AUTHENTICATE") {
				const plain = args.split(" ")[1];
				if (plain !== undefined) acceptAuth(tag!, plain);
				else { authTag = tag; send("+"); }
				return;
			}
			if (!authenticated) { send(`${tag} NO Authentication required`); return; }
			if (verb === "LIST") { send('* LIST (\\HasNoChildren) "/" "INBOX"'); ok(); return; }
			if (verb === "EXAMINE") {
				selected = true;
				send("* FLAGS (\\Seen)");
				send(`* ${messages.length} EXISTS`);
				send(`* OK [UIDVALIDITY ${validity}] Fixture generation`);
				send(`* OK [UIDNEXT ${messages.length + 1}] Fixture cursor`);
				send(`${tag} OK [READ-ONLY] INBOX examined`);
				return;
			}
			if (verb === "IDLE" && selected) { idling = tag!; send("+ idling"); return; }
			if (verb === "NOOP") { ok(); return; }
			if (verb === "LOGOUT") { send("* BYE"); ok(); socket.end(); return; }
			if (verb === "UID" && selected && args.startsWith("SEARCH ")) {
				const range = /(?:^| )UID ([\d*:,]+)/i.exec(args)?.[1];
				const search = (field: string) => new RegExp(`${field} (?:"([^"]*)"|(\\S+))`, "i").exec(args)?.slice(1).find(Boolean)?.toLowerCase();
				const subject = search("SUBJECT");
				const from = search("FROM");
				const found = messages.filter((m) => (range === undefined || includesUid(range, m.uid, messages.length))
					&& (subject === undefined || m.subject.toLowerCase().includes(subject))
					&& (from === undefined || "sender@example.test".includes(from)));
				send(`* SEARCH${found.length ? ` ${found.map((m) => m.uid).join(" ")}` : ""}`);
				ok();
				return;
			}
			if (verb === "UID" && selected && args.startsWith("FETCH ")) {
				const request = args.slice(6);
				const set = uidSet.exec(request)?.[1] ?? "";
				for (const m of messages.filter((message) => includesUid(set, message.uid, messages.length))) {
					const attributes = [`UID ${m.uid}`];
					const literals: Buffer[] = [];
					if (request.includes("RFC822.SIZE")) attributes.push("RFC822.SIZE 800");
					if (request.includes("INTERNALDATE")) attributes.push(`INTERNALDATE "${imapDate(m.date)}"`);
					if (request.includes("ENVELOPE") && m.bare) attributes.push("ENVELOPE NIL");
					else if (request.includes("ENVELOPE")) {
						const from = '(("Sender" NIL "sender" "example.test"))';
						attributes.push(`ENVELOPE ("${m.date.toUTCString()}" "${m.subject}" ${from} ${from} ${from} (("Goblin" NIL "goblin" "example.test")) NIL NIL NIL "<fixture-${m.identity}@example.test>")`);
					}
					if (request.includes("BODYSTRUCTURE")) {
						const inline = m.html ? `"HTML" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${htmlBody.length}` : `"PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${Buffer.byteLength(m.wide ? wideBody : body)}`;
						attributes.push(`BODYSTRUCTURE (("TEXT" ${inline} 1 NIL ("INLINE" NIL)) ("TEXT" "PLAIN" ("NAME" "private.txt") NIL NIL "7BIT" 60 1 NIL ("ATTACHMENT" ("FILENAME" "private.txt"))) "MIXED" ("BOUNDARY" "fixture") NIL)`);
					}
					for (const part of request.matchAll(/BODY\.PEEK\[(.*?)\](?:<(\d+)\.(\d+)>)?/g)) {
						const key = part[1];
						const offset = part[2];
						const start = Number(offset ?? 0);
						const value = key === "1.MIME" ? Buffer.from(`Content-Type: text/${m.html ? "html" : "plain"}; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n`)
							: key === "1" ? Buffer.from(m.html ? htmlBody : m.wide ? wideBody : body).subarray(start, part[3] === undefined ? undefined : start + Number(part[3])) : Buffer.from("UNEXPECTED ATTACHMENT OR RAW FETCH");
						event(key === "1" || key === "1.MIME" ? "IMAP text part requested" : "IMAP unexpected part requested");
						attributes.push(`BODY[${key}]${offset === undefined ? "" : `<${offset}>`} {${value.length}}\r\n\0`);
						literals.push(value);
					}
					const around = `* ${m.uid} FETCH (${attributes.join(" ")})\r\n`.split("\0");
					socket.write(Buffer.concat(around.flatMap((piece, index) => [Buffer.from(piece), literals[index] ?? Buffer.alloc(0)])));
				}
				ok();
				return;
			}
			send(`${tag} BAD Unsupported command`);
		});
	};
	const serveSmtp = (socket: TLSSocket, greeting: boolean) => {
		const send = (text: string) => socket.write(`${text}\r\n`);
		let authenticated = false;
		let data = false;
		let envelopeFrom = "";
		let recipients: string[] = [];
		let lines: string[] = [];
		if (greeting) send("220 localhost fixture SMTP");
		receiveLines(socket, (line) => {
			if (data) {
				if (line !== ".") { lines.push(line); return; }
				data = false;
				deliveries++;
				appendFileSync(join(home, "mailbox-delivery.jsonl"), `${JSON.stringify({ envelopeFrom, recipients, mime: lines.join("\r\n") })}\n`);
				event("SMTP accepted DATA");
				if (lines.includes("Subject: Fixture unknown result")) { socket.destroy(); return; }
				send("250 2.0.0 fixture accepted");
				return;
			}
			if (/^EHLO /i.test(line)) { send("250-localhost fixture SMTP\r\n250 AUTH PLAIN"); return; }
			if (line.startsWith("AUTH PLAIN ")) {
				event("SMTP AUTH over TLS");
				authenticated = Buffer.from(line.slice(11), "base64").toString().split("\0").at(-1) === fixturePassword;
				send(authenticated ? "235 2.7.0 fixture authenticated" : "535 5.7.8 bad fixture login");
				return;
			}
			if (!authenticated) { send("530 5.7.0 authenticate first"); return; }
			if (line.startsWith("MAIL FROM:")) { envelopeFrom = line.slice(10); recipients = []; lines = []; send("250 sender accepted"); return; }
			if (line.startsWith("RCPT TO:<refused@")) { send("550 5.1.1 no such fixture user"); return; }
			if (line.startsWith("RCPT TO:")) { recipients.push(line.slice(8)); send("250 recipient accepted"); return; }
			if (line === "DATA") { data = true; send("354 Start fixture mail input"); return; }
			if (line === "QUIT") { send("221 bye"); socket.end(); return; }
			send("500 Unsupported fixture command");
		});
	};
	const imap = createServer(options, (socket) => serveImap(socket, true));
	const smtp = createServer(options, (socket) => serveSmtp(socket, true));
	const imapStarttls = createTcpServer((raw) => {
		const caps = "IMAP4rev1 STARTTLS LOGINDISABLED";
		raw.write(`* OK [CAPABILITY ${caps}] Local fixture IMAP\r\n`);
		receiveLines(raw, (line, detach) => {
			const [tag, verb] = line.split(" ", 2);
			if (verb === "CAPABILITY") { raw.write(`* CAPABILITY ${caps}\r\n${tag} OK CAPABILITY completed\r\n`); return; }
			if (verb !== "STARTTLS") { raw.write(`${tag} NO STARTTLS required\r\n`); return; }
			event("IMAP STARTTLS");
			raw.write(`${tag} OK Begin TLS\r\n`);
			detach();
			serveImap(new TLSSocket(raw, { isServer: true, secureContext }), false);
		});
	});
	const smtpStarttls = createTcpServer((raw) => {
		raw.write("220 localhost fixture SMTP\r\n");
		receiveLines(raw, (line, detach) => {
			if (/^EHLO /i.test(line)) { raw.write("250-localhost fixture SMTP\r\n250 STARTTLS\r\n"); return; }
			if (line !== "STARTTLS") { raw.write("530 STARTTLS required\r\n"); return; }
			event("SMTP STARTTLS");
			raw.write("220 Begin TLS\r\n");
			detach();
			serveSmtp(new TLSSocket(raw, { isServer: true, secureContext }), false);
		});
	});

	const servers = [imap, smtp, imapStarttls, smtpStarttls];
	const connections = new Set<Socket>();
	for (const server of servers) server.on("connection", (socket) => {
		connections.add(socket);
		socket.on("close", () => connections.delete(socket));
	});
	const ports = {
		imap: await bind(imap), imapStarttls: await bind(imapStarttls),
		smtp: await bind(smtp), smtpStarttls: await bind(smtpStarttls),
	};
	writeFileSync(fixturePorts(home), JSON.stringify(ports));
	return {
		close() {
			for (const server of servers) server.close();
			for (const socket of connections) socket.destroy();
		},
		fetch(req: Request): Response {
			if (req.method === "GET") return Response.json({ deliveries, messages: messages.length, validity });
			if (req.method !== "POST") return new Response("method", { status: 405 });
			const query = new URL(req.url).searchParams;
			const gap = query.get("gap") === "1";
			const reset = query.get("reset") === "1";
			const arrivedAt = z.iso.datetime().nullable().safeParse(query.get("arrivedAt"));
			if (!arrivedAt.success) return new Response("expected arrivedAt in UTC ISO format", { status: 400 });
			if (reset) {
				validity++;
				messages.reverse().forEach((message, index) => { message.uid = index + 1; });
			}
			if (gap || reset) for (const socket of clients.keys()) socket.destroy();
			const uid = messages.length + 1;
			messages.push({
				uid, identity: ++identity, html: query.get("html") === "1", bare: query.get("bare") === "1", wide: query.get("wide") === "1", subject: reset ? "Reset fixture" : gap ? "Gap fixture"
					: query.get("long") === "1" ? `${"x".repeat(500)} Long fixture tail` : "Pushed fixture",
				date: arrivedAt.data === null ? new Date() : new Date(arrivedAt.data),
			});
			if (!gap && !reset) for (const client of clients.values()) client.exists();
			return Response.json(reset ? { uid, validity } : { uid });
		},
	};
}
