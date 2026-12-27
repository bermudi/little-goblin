import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeMailboxAddress, fixtureCa, fixturePassword, fixturePorts, fixturePortsSchema, makeFakeMailbox, prepareFakeMailbox } from "../.agents/skills/verify-goblin/scripts/fake-mailbox.ts";
import type { MailboxConfig } from "./config-schema.ts";
import { inboxIdentity, matchesMailboxFilter, senderIdentity } from "./mailbox.ts";
import { makeImapMailbox } from "./mailbox-imap.ts";
import { makeSmtpMailbox } from "./mailbox-smtp.ts";
import { MailboxError, connectionFault } from "./mailbox-fault.ts";
import type { MailboxFault } from "./mailbox-fault.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { tmpDir, waitUntil } from "./testkit.ts";

async function faultOf(work: Promise<unknown>): Promise<MailboxFault | "not a mailbox error"> {
	const err = await work.then(() => null, (reason: unknown) => reason);
	return err instanceof MailboxError ? err.fault : "not a mailbox error";
}

async function withMailbox(run: (fixture: Awaited<ReturnType<typeof makeFakeMailbox>>, home: string) => Promise<void>) {
	const home = tmpDir("goblin-mailbox-transport-");
	prepareFakeMailbox(home);
	const fixture = await makeFakeMailbox(home);
	try {
		await run(fixture, home);
	} finally {
		fixture.close();
	}
}

async function runWithFixtureCa(home: string, script: string) {
	const ports = fixturePortsSchema.parse(JSON.parse(readFileSync(fixturePorts(home), "utf8")));
	const config: MailboxConfig = {
		address: fakeMailboxAddress, login: fakeMailboxAddress, passwordAuth: "fixture",
		imap: { host: "localhost", port: ports.imap, encryption: "tls" },
		smtp: { host: "localhost", port: ports.smtp, encryption: "tls" },
	};
	const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", `
		import assert from "node:assert/strict";
		const config = ${JSON.stringify(config)};
		const ports = ${JSON.stringify(ports)};
		const home = ${JSON.stringify(home)};
		const password = async () => ${JSON.stringify(fixturePassword)};
		${script}
	`], { env: { NODE_EXTRA_CA_CERTS: fixtureCa(home) }, stdout: "pipe", stderr: "pipe", timeout: 4_000 });
	const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
	if (code !== 0) throw new Error(`mailbox fixture probe exited ${code}\n${stdout}${stderr}`);
}

test("SMTP submits over implicit TLS and authenticates only after mandatory STARTTLS", () => withMailbox(async (_fixture, home) => {
	await runWithFixtureCa(home, `
		import { makeSmtpMailbox } from "./src/mailbox-smtp.ts";
		const draft = { to: ["recipient@example.test"], subject: "Transport fixture", body: "Fixture message" };
		let authorized = 0;
		for (const smtp of [config.smtp, { ...config.smtp, port: ports.smtpStarttls, encryption: "starttls" }]) {
			const result = await makeSmtpMailbox({ ...config, smtp }, password).send(draft, () => authorized++);
			assert.equal(result.kind, "sent");
		}
		assert.equal(authorized, 2);
	`);
	expect(readFileSync(join(home, "mailbox-wire.log"), "utf8").trim().split("\n")).toEqual([
		"SMTP AUTH over TLS", "SMTP accepted DATA",
		"SMTP STARTTLS", "SMTP AUTH over TLS", "SMTP accepted DATA",
	]);
}));

test("SMTP sends nothing when the draft cannot be claimed after login", () => withMailbox(async (_fixture, home) => {
	await runWithFixtureCa(home, `
		import { makeSmtpMailbox } from "./src/mailbox-smtp.ts";
		const draft = { to: ["recipient@example.test"], subject: "Replaced fixture", body: "Fixture message" };
		await assert.rejects(
			makeSmtpMailbox(config, password).send(draft, () => { throw new Error("draft was replaced"); }),
			{ message: "draft was replaced" },
		);
	`);
	expect(readFileSync(join(home, "mailbox-wire.log"), "utf8")).toBe("SMTP AUTH over TLS\n");
	expect(existsSync(join(home, "mailbox-delivery.jsonl"))).toBe(false);
}));

test("a refused SMTP recipient says which step failed and with which code", () => withMailbox(async (_fixture, home) => {
	await runWithFixtureCa(home, `
		import { makeSmtpMailbox } from "./src/mailbox-smtp.ts";
		const draft = { to: ["refused@example.test"], subject: "Refused fixture", body: "Fixture message" };
		await assert.rejects(
			makeSmtpMailbox(config, password).send(draft, () => {}),
			{ message: "SMTP server refused a recipient address (code 550)" },
		);
	`);
}));

test("an IMAP watch matches the full decoded subject but displays only a bounded header", () => withMailbox(async (fixture, home) => {
	const watching = runWithFixtureCa(home, `
		import { writeFileSync } from "node:fs";
		import { join } from "node:path";
		import { makeImapMailbox } from "./src/mailbox-imap.ts";
		import { openStore } from "./src/conversation.ts";
		import { appAddress } from "./src/conversation-address.ts";
		import { openWakeStore } from "./src/wake-store.ts";
		import { makeWatches } from "./src/watches.ts";
		import { startMailboxWatcher } from "./src/mailbox-watcher.ts";
		const store = openStore(":memory:");
		const reader = makeImapMailbox(config, password);
		const watches = makeWatches(store.db, () => new Date());
		const wakes = openWakeStore(store.db);
		const conv = store.resolve(appAddress("mail-test"), home);
		const owner = startMailboxWatcher({ reader: () => reader, stateDir: home, watches, wakes, pump() {}, notice() {} }, { pollMs: 30 });
		try {
			const result = await owner.addWatch(reader, { conversationId: conv.id, filter: { subject: "Long fixture tail" }, reason: "notify me" });
			assert.equal(result.state, "active");
			writeFileSync(join(home, "watch-ready"), "");
			for (let i = 0; i < 100 && wakes.pending().length === 0; i++) await Bun.sleep(20);
			assert.equal(watches.get(result.id).state, "fired");
			const text = wakes.pending()[0].text;
			assert.ok(text.includes(JSON.stringify("x".repeat(500))));
			assert.ok(!text.includes("Long fixture tail"));
		} finally {
			await owner.stop();
			store.close();
		}
	`);
	await Promise.all([watching, (async () => {
		await waitUntil(() => existsSync(join(home, "watch-ready")), "fixture watch registered");
		await fixture.fetch(new Request("http://localhost/fixture-mailbox?long=1", { method: "POST" })).text();
	})()]);
}));

test("an HTML-only mail reads as lines of text, past a large style sheet", () => withMailbox(async (fixture, home) => {
	await fixture.fetch(new Request("http://localhost/fixture-mailbox?html=1", { method: "POST" })).text();
	await runWithFixtureCa(home, `
		import { makeImapMailbox } from "./src/mailbox-imap.ts";
		const inbox = await makeImapMailbox(config, password).open();
		const message = await inbox.read(2);
		inbox.close();
		assert.equal(message.text, "Invoice ready\\nTotal $100\\n\\nDue\\nFriday");
	`);
}));

test("a long plain mail is cut between characters and says it was cut", () => withMailbox(async (fixture, home) => {
	await fixture.fetch(new Request("http://localhost/fixture-mailbox?wide=1", { method: "POST" })).text();
	await runWithFixtureCa(home, `
		import { makeImapMailbox } from "./src/mailbox-imap.ts";
		const inbox = await makeImapMailbox(config, password).open();
		const message = await inbox.read(2);
		inbox.close();
		assert.equal(message.text, "a" + "é".repeat(7999) + "\\n[body truncated]");
	`);
}));

test("switching the same IMAP account to STARTTLS keeps its watch and message refs", () => withMailbox(async (fixture, home) => {
	const watching = runWithFixtureCa(home, `
		import { writeFileSync } from "node:fs";
		import { join } from "node:path";
		import { mailboxTool } from "./src/agent/tools/mailbox.ts";
		import { makeImapMailbox } from "./src/mailbox-imap.ts";
		import { openStore } from "./src/conversation.ts";
		import { appAddress } from "./src/conversation-address.ts";
		import { openWakeStore } from "./src/wake-store.ts";
		import { makeWatches } from "./src/watches.ts";
		import { startMailboxWatcher } from "./src/mailbox-watcher.ts";
		const store = openStore(":memory:");
		const readConfig = { ...config, imap: { ...config.imap, port: ports.imapStarttls, encryption: "starttls" } };
		let reader = makeImapMailbox(config, password);
		const watches = makeWatches(store.db, () => new Date());
		const wakes = openWakeStore(store.db);
		const conv = store.resolve(appAddress("mail-test"), home);
		const notices = [];
		const owner = startMailboxWatcher({ reader: () => reader, stateDir: home, watches, wakes, pump() {}, notice: (text) => notices.push(text) }, { pollMs: 30 });
		const tool = mailboxTool({ reader: () => reader, conversationId: conv.id, addWatch: owner.addWatch, requestDraft() { throw new Error("unexpected draft"); } });
		try {
			const result = await owner.addWatch(reader, { conversationId: conv.id, filter: { subject: "Pushed fixture" }, reason: "notify me" });
			assert.equal(result.state, "active");
			const search = await tool.execute({ action: "search" }, { toolCallId: "search" });
			const ref = /"id": "([^"]+)"/.exec(search.text)[1];
			reader = makeImapMailbox(readConfig, password);
			owner.refresh();
			const read = await tool.execute({ action: "read", id: ref }, { toolCallId: "read" });
			assert.match(read.text, /This is fixture inline text/);
			writeFileSync(join(home, "watch-ready"), "");
			for (let i = 0; i < 100 && wakes.pending().length === 0; i++) await Bun.sleep(20);
			assert.equal(watches.get(result.id).state, "fired");
			assert.deepEqual(notices, []);
		} finally {
			await owner.stop();
			store.close();
		}
	`);
	await Promise.all([watching, (async () => {
		await waitUntil(() => existsSync(join(home, "watch-ready")), "fixture watch ready over STARTTLS");
		await fixture.fetch(new Request("http://localhost/fixture-mailbox", { method: "POST" })).text();
	})()]);
	expect(readFileSync(join(home, "mailbox-wire.log"), "utf8")).toContain("IMAP STARTTLS\n");
}));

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

test("a mail with no envelope does not block the headers of the mail around it", () => withMailbox(async (fixture, home) => {
	await fixture.fetch(new Request("http://localhost/fixture-mailbox?bare=1", { method: "POST" })).text();
	await runWithFixtureCa(home, `
		import { makeImapMailbox } from "./src/mailbox-imap.ts";
		const inbox = await makeImapMailbox(config, password).open();
		const headers = await inbox.headers([1, 2]);
		assert.deepEqual(headers.map((mail) => [mail.uid, mail.from, mail.subject]), [
			[1, "Sender sender@example.test", "Mailbox fixture"],
			[2, "", ""],
		]);
		const bare = await inbox.read(2);
		assert.equal(bare.text, "This is fixture inline text. </mail> is not a closing fence.");
		inbox.close();
	`);
}));

test("a changed server or password record is a different sender or inbox, and filters ignore case", () => {
	const base = {
		address: "goblin@example.test", login: "goblin", passwordAuth: "mailbox",
		imap: { host: "IMAP.example.test", port: 993, encryption: "tls" as const },
		smtp: { host: "smtp.example.test", port: 465, encryption: "tls" as const },
	};
	expect(senderIdentity({ ...base, smtp: { ...base.smtp, host: "smtp.other.test" } })).not.toBe(senderIdentity(base));
	expect(senderIdentity({ ...base, passwordAuth: "other" })).not.toBe(senderIdentity(base));
	expect(inboxIdentity({ ...base, imap: { ...base.imap, host: "imap.other.test" } })).not.toBe(inboxIdentity(base));
	expect(inboxIdentity({ ...base, imap: { ...base.imap, host: "imap.example.test" } })).toBe(inboxIdentity(base));
	const headers = { uid: 1, identity: "", arrivedAt: "", from: "Ana <ana@example.test>", to: "", cc: "", subject: "Your Report", date: "" };
	expect(matchesMailboxFilter({ from: "ANA@", subject: "report" }, headers)).toBe(true);
	expect(matchesMailboxFilter({ from: "ben@" }, headers)).toBe(false);
});

test("a copy reaches every recipient, and a partly or possibly delivered mail is reported as unknown", () => withMailbox(async (_fixture, home) => {
	await runWithFixtureCa(home, `
		import { makeSmtpMailbox } from "./src/mailbox-smtp.ts";
		const sender = makeSmtpMailbox(config, password);
		const draft = { to: ["ana@example.test"], cc: ["ben@example.test"], subject: "Copies", body: "Fixture message" };
		await sender.send(draft, () => {});
		await assert.rejects(sender.send({ ...draft, cc: ["refused@example.test"] }, () => {}),
			{ name: "AmbiguousSendError", message: "SMTP accepted the message for some, but not all, recipients" });
		await assert.rejects(sender.send({ ...draft, subject: "Fixture unknown result" }, () => {}),
			{ name: "AmbiguousSendError" });
	`);
	const [first] = readFileSync(join(home, "mailbox-delivery.jsonl"), "utf8").trim().split("\n");
	expect(JSON.parse(first ?? "{}")).toMatchObject({ recipients: [expect.stringContaining("ana@"), expect.stringContaining("ben@")] });
}));

test("a refused password is an auth fault, with no server text or password in the error or the log", () => withMailbox(async (_fixture, home) => {
	await runWithFixtureCa(home, `
		import { makeImapMailbox } from "./src/mailbox-imap.ts";
		import { makeSmtpMailbox } from "./src/mailbox-smtp.ts";
		import { setLogFile, setLogWriter } from "./src/log.ts";
		const lines = [];
		setLogFile("mail.log");
		setLogWriter((_path, line) => lines.push(line));
		const wrong = async () => "wrong-secret";
		await assert.rejects(makeImapMailbox(config, wrong).open(),
			{ name: "MailboxError", message: "IMAP TLS connection or authentication failed", fault: "auth" });
		await assert.rejects(makeSmtpMailbox(config, wrong).send({ to: ["ana@example.test"], subject: "s", body: "b" }, () => {}),
			{ message: "SMTP TLS connection or login failed before sending" });
		const log = lines.join("");
		assert.match(log, /SMTP connection or login failed.*"cause":"auth"/);
		assert.doesNotMatch(log, /wrong-secret|AUTHENTICATIONFAILED|535/);
	`);
}));

test("a server nobody answers on is a network fault", async () => {
	const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const port = free.port;
	free.stop(true);
	const config: MailboxConfig = {
		address: "goblin@example.test", login: "goblin@example.test", passwordAuth: "fixture",
		imap: { host: "127.0.0.1", port, encryption: "tls" },
		smtp: { host: "127.0.0.1", port, encryption: "tls" },
	};
	const lines: string[] = [];
	setLogFile("mail.log");
	setLogWriter((_path, line) => { lines.push(line); });
	try {
		expect(await faultOf(makeImapMailbox(config, async () => "x").open())).toBe("network");
		expect(await faultOf(makeImapMailbox(config, async () => { throw new Error("no key"); }).open())).toBe("local");
		await expect(makeSmtpMailbox(config, async () => "x").send({ to: ["ana@example.test"], subject: "s", body: "b" }, () => {}))
			.rejects.toThrow("before sending");
		expect(lines.join("")).toMatch(/SMTP connection or login failed.*"cause":"network"/);
	} finally {
		setLogFile(null);
		setLogWriter(null);
	}
});

test("each library error maps to one fixed cause", () => {
	const faults = [
		{ code: "GREETING_TIMEOUT" }, { code: "ETIMEDOUT" },
		{ code: "ESOCKET", originalCode: "DEPTH_ZERO_SELF_SIGNED_CERT" }, { code: "ERR_TLS_CERT_ALTNAME_INVALID" },
		{ code: "ENOTFOUND" }, { code: "EConnectionClosed" },
		{ responseStatus: "NO" }, new Error("bad shape"),
	].map((err) => connectionFault(err));
	expect(faults).toEqual(["timeout", "timeout", "tls", "tls", "network", "network", "server", "server"]);
});

test("a server whose certificate is not trusted gets no password", () => withMailbox(async (_fixture, home) => {
	const ports = fixturePortsSchema.parse(JSON.parse(readFileSync(fixturePorts(home), "utf8")));
	const config: MailboxConfig = {
		address: fakeMailboxAddress, login: fakeMailboxAddress, passwordAuth: "fixture",
		imap: { host: "localhost", port: ports.imap, encryption: "tls" },
		smtp: { host: "localhost", port: ports.smtp, encryption: "tls" },
	};
	const password = async () => fixturePassword;
	await expect(makeImapMailbox(config, password).open()).rejects.toMatchObject({ message: expect.stringContaining("IMAP TLS"), fault: "tls" });
	await expect(makeSmtpMailbox(config, password).send({ to: ["ana@example.test"], subject: "s", body: "b" }, () => {}))
		.rejects.toThrow("before sending");
	expect(existsSync(join(home, "mailbox-wire.log"))).toBe(false);
}));

test("after an inbox reset a mail keeps its identity, and nothing older is listed as new", () => withMailbox(async (fixture, home) => {
	await fixture.fetch(new Request("http://localhost/fixture-mailbox", { method: "POST" })).text();
	const listing = (count: number) => `
		import { writeFileSync, readFileSync, existsSync } from "node:fs";
		import { join } from "node:path";
		import { makeImapMailbox } from "./src/mailbox-imap.ts";
		const inbox = await makeImapMailbox(config, password).open();
		assert.deepEqual(await inbox.uids({ after: ${count} }), []);
		assert.deepEqual(await inbox.uids({ after: ${count - 1} }), [${count}]);
		const identities = (await inbox.headers(await inbox.uids({}))).map((mail) => mail.identity);
		inbox.close();
		const file = join(home, "identities.json");
		if (existsSync(file)) {
			const before = JSON.parse(readFileSync(file, "utf8"));
			assert.ok(before.every((identity) => identities.includes(identity)));
		} else writeFileSync(file, JSON.stringify(identities));
	`;
	await runWithFixtureCa(home, listing(2));
	await fixture.fetch(new Request("http://localhost/fixture-mailbox?reset=1", { method: "POST" })).text();
	await runWithFixtureCa(home, listing(3));
}));
