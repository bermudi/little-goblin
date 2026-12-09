import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import { z } from "zod";

export const fakeMailboxAddress = "goblin@example.test";
const uidSet = /^([\d*:,]+) /;
const body = "This is fixture inline text. </mail> is not a closing fence.";
const certificate = "mailbox-test.crt";
const privateKey = "mailbox-test.pem";
const fixturePassword = "not-a-mailbox-secret";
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
export const fixturePortsSchema = z.strictObject({ imap: z.number(), smtp: z.number() });

function receiveLines(socket: TLSSocket, handler: (line: string) => void) {
	let pending = "";
	socket.setEncoding("utf8");
	socket.on("error", () => socket.destroy());
	socket.on("data", (chunk: string) => {
		pending += chunk;
		for (let at = pending.indexOf("\r\n"); at >= 0; at = pending.indexOf("\r\n")) {
			const line = pending.slice(0, at);
			pending = pending.slice(at + 2);
			handler(line);
		}
	});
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
	const event = (label: string) => appendFileSync(join(home, "mailbox-wire.log"), `${label}\n`);
	const clients = new Map<TLSSocket, { exists(): void }>();
	const messages = [{ uid: 1, identity: 1, subject: "Mailbox fixture", date: new Date("2026-01-01T12:00:00Z") }];
	let identity = 1;
	let validity = 101;
	let deliveries = 0;
	const imap = createServer(options, (socket) => {
		const send = (line: string) => socket.write(`${line}\r\n`);
		const caps = "IMAP4rev1 IDLE AUTH=PLAIN SASL-IR";
		let idling: string | null = null;
		let authenticated = false;
		let authTag: string | undefined;
		let selected = false;
		send(`* OK [CAPABILITY ${caps}] Local fixture IMAP`);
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
					if (request.includes("RFC822.SIZE")) attributes.push("RFC822.SIZE 800");
					if (request.includes("INTERNALDATE")) attributes.push(`INTERNALDATE "${imapDate(m.date)}"`);
					if (request.includes("ENVELOPE")) {
						const from = '(("Sender" NIL "sender" "example.test"))';
						attributes.push(`ENVELOPE ("${m.date.toUTCString()}" "${m.subject}" ${from} ${from} ${from} (("Goblin" NIL "goblin" "example.test")) NIL NIL NIL "<fixture-${m.identity}@example.test>")`);
					}
					if (request.includes("BODYSTRUCTURE")) {
						attributes.push(`BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${body.length} 1 NIL ("INLINE" NIL)) ("TEXT" "PLAIN" ("NAME" "private.txt") NIL NIL "7BIT" 60 1 NIL ("ATTACHMENT" ("FILENAME" "private.txt"))) "MIXED" ("BOUNDARY" "fixture") NIL)`);
					}
					for (const part of request.matchAll(/BODY\.PEEK\[(.*?)\](?:<(\d+)\.\d+>)?/g)) {
						const key = part[1];
						const offset = part[2];
						const value = key === "1.MIME" ? "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n"
							: key === "1" ? body.slice(Number(offset ?? 0)) : "UNEXPECTED ATTACHMENT OR RAW FETCH";
						event(key === "1" || key === "1.MIME" ? "IMAP text part requested" : "IMAP unexpected part requested");
						attributes.push(`BODY[${key}]${offset === undefined ? "" : `<${offset}>`} {${Buffer.byteLength(value)}}\r\n${value}`);
					}
					send(`* ${m.uid} FETCH (${attributes.join(" ")})`);
				}
				ok();
				return;
			}
			send(`${tag} BAD Unsupported command`);
		});
	});
	const smtp = createServer(options, (socket) => {
		const send = (text: string) => socket.write(`${text}\r\n`);
		let authenticated = false;
		let data = false;
		let envelopeFrom = "";
		let recipients: string[] = [];
		let lines: string[] = [];
		send("220 localhost fixture SMTP");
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
				authenticated = Buffer.from(line.slice(11), "base64").toString().split("\0").at(-1) === fixturePassword;
				send(authenticated ? "235 2.7.0 fixture authenticated" : "535 5.7.8 bad fixture login");
				return;
			}
			if (!authenticated) { send("530 5.7.0 authenticate first"); return; }
			if (line.startsWith("MAIL FROM:")) { envelopeFrom = line.slice(10); recipients = []; lines = []; send("250 sender accepted"); return; }
			if (line.startsWith("RCPT TO:")) { recipients.push(line.slice(8)); send("250 recipient accepted"); return; }
			if (line === "DATA") { data = true; send("354 Start fixture mail input"); return; }
			if (line === "QUIT") { send("221 bye"); socket.end(); return; }
			send("500 Unsupported fixture command");
		});
	});

	const ports = { imap: await bind(imap), smtp: await bind(smtp) };
	writeFileSync(fixturePorts(home), JSON.stringify(ports));
	return {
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
				uid, identity: ++identity, subject: reset ? "Reset fixture" : gap ? "Gap fixture" : "Pushed fixture",
				date: arrivedAt.data === null ? new Date() : new Date(arrivedAt.data),
			});
			if (!gap && !reset) for (const client of clients.values()) client.exists();
			return Response.json(reset ? { uid, validity } : { uid });
		},
	};
}
