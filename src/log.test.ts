// The transient path (ENOSPC-style) needs a fake writer — the real
// filesystem can't be asked to fail that way portably.

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log, setLogFile, setLogLevel, setLogStream, setLogWriter, type LogLevel } from "./log.ts";

let dirs: string[] = [];
function tmpHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "goblin-log-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	setLogFile(null);
	setLogWriter(null);
	setLogStream(null);
	setLogLevel("info");
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
	dirs = [];
});

function lines(path: string): Record<string, unknown>[] {
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

function errno(code: string, msg: string): NodeJS.ErrnoException {
	const err = new Error(msg) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

describe("file sink", () => {
	test("attached sink receives every emitted line", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		log.info("hello", { a: 1 });
		const [first] = lines(target);
		expect(first).toMatchObject({ level: "info", msg: "hello", a: 1 });
	});

	test("missing parent directory is created on first write", () => {
		const dir = tmpHome();
		const target = join(dir, "state", "nested", "goblin.log");
		setLogFile(target);
		log.info("creates parents");
		expect(existsSync(target)).toBe(true);
	});

	test("a permanently broken target kills the sink for the run — and never throws", () => {
		const dir = tmpHome();
		// A regular file where a directory would need to be: every open
		// of the target fails ENOTDIR — permanent by policy.
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a directory");
		const target = join(blocker, "goblin.log");
		setLogFile(target);
		expect(() => log.info("first")).not.toThrow();
		expect(() => log.warn("second")).not.toThrow();
		expect(existsSync(target)).toBe(false);
	});

	test("attaching a new target revives a dead sink", () => {
		const dir = tmpHome();
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a directory");
		setLogFile(join(blocker, "goblin.log"));
		log.info("dies here");
		const fresh = join(dir, "goblin.log");
		setLogFile(fresh);
		log.info("lives again");
		const msgs = lines(fresh).map((l) => l.msg);
		expect(msgs).toContain("lives again");
	});

	test("a transient error degrades the sink — later writes recover, the file keeps filling", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		let fail = true;
		setLogWriter((path, line) => {
			if (fail) {
				fail = false;
				throw errno("ENOSPC", "ENOSPC: no space left on device");
			}
			appendFileSync(path, line);
		});
		// Lost to the full disk (stdout only); the sink stays alive.
		expect(() => log.info("lost to the full disk")).not.toThrow();
		// Disk freed — it lands, and the sink recovers.
		log.info("recovered line");
		expect(lines(target).map((l) => l.msg)).toEqual(["recovered line"]);
		// The sink is not dead: a third line still lands.
		log.info("still alive");
		expect(lines(target).map((l) => l.msg)).toEqual(["recovered line", "still alive"]);
	});

	test("a full disk quota degrades the sink like a full disk", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		let fail = true;
		setLogWriter((path, line) => {
			if (fail) {
				fail = false;
				throw errno("EDQUOT", "EDQUOT: disk quota exceeded");
			}
			appendFileSync(path, line);
		});
		log.info("lost to the quota");
		log.info("after the quota was raised");
		expect(lines(target).map((l) => l.msg)).toEqual(["after the quota was raised"]);
	});

	test("an ENOENT recreate whose retry hits a transient error degrades, not dies", () => {
		const dir = tmpHome();
		const target = join(dir, "state", "goblin.log");
		setLogFile(target);
		let calls = 0;
		setLogWriter((path, line) => {
			calls++;
			// Call 1 fails ENOENT; the post-mkdir retry hits the full disk
			// — transient, must not kill.
			if (calls === 1) throw errno("ENOENT", "ENOENT: no such file or directory");
			if (calls === 2) throw errno("ENOSPC", "ENOSPC: no space left on device");
			appendFileSync(path, line);
		});
		log.info("first");
		// The sink survived the compound failure — later writes land.
		log.info("second");
		log.info("third");
		expect(calls).toBe(4);
		expect(lines(target).map((l) => l.msg)).toEqual(["second", "third"]);
	});
});

describe("error parity", () => {
	test("warn with fields only keeps its two-arg shape", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		log.warn("shape pin", { conversation: "c-1", attempt: 2 });
		const [first] = lines(target);
		expect(first).toMatchObject({
			level: "warn",
			msg: "shape pin",
			conversation: "c-1",
			attempt: 2,
		});
		expect(first).not.toHaveProperty("error");
	});

	test("warn with an error emits message, stack, and the cause chain", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		const root = new Error("root failure");
		const middle = new Error("middle failure", { cause: root });
		const top = new Error("top failure", { cause: middle });
		log.warn("request failed", top, { conversation: "c-2" });
		const [first] = lines(target);
		expect(first).toMatchObject({
			level: "warn",
			msg: "request failed",
			error: "top failure",
			conversation: "c-2",
			cause: [
				{ message: "middle failure", stack: middle.stack },
				{ message: "root failure", stack: root.stack },
			],
		});
		expect(typeof first!.stack).toBe("string");
	});

	test("a cyclic cause chain terminates", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		const a = new Error("cycle a");
		const b = new Error("cycle b", { cause: a });
		a.cause = b;
		// Must still emit a parseable line carrying the error.
		log.warn("cyclic", a);
		const [first] = lines(target);
		expect(first).toMatchObject({ level: "warn", msg: "cyclic", error: "cycle a" });
		// b recorded once as a cause; the revisit of a is dropped by the seen-set.
		expect(first!.cause).toEqual([{ message: "cycle b", stack: b.stack }]);
	});

	test("the cause walk is depth-bounded", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		const e4 = new Error("e4");
		const e3 = new Error("e3", { cause: e4 });
		const e2 = new Error("e2", { cause: e3 });
		const e1 = new Error("e1", { cause: e2 });
		const top = new Error("e0", { cause: e1 });
		log.warn("deep", top);
		const [first] = lines(target);
		const messages = (first!.cause as { message: unknown }[]).map((c) => c.message);
		expect(messages).toEqual(["e1", "e2", "e3"]);
	});

	test("error carries the cause chain too", () => {
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		const root = new Error("root failure");
		const wrapped = new Error("wrapped failure", { cause: root });
		log.error("delivery failed", wrapped, { chat: 42 });
		const [first] = lines(target);
		expect(first).toMatchObject({
			level: "error",
			msg: "delivery failed",
			error: "wrapped failure",
			chat: 42,
			cause: [{ message: "root failure", stack: root.stack }],
		});
	});
});

describe("report-stream routing", () => {
	test("routed emissions land on stderr, never stdout; the file sink is unaffected", () => {
		// Doctor's worker and collector must keep stdout to exactly one
		// report (design/doctor.md): proc.ts's pipe cancel/drain warns are
		// the live leak, so the routing channel — not their racy trigger —
		// is what gets pinned here.
		const dir = tmpHome();
		const target = join(dir, "goblin.log");
		setLogFile(target);
		const stdout: string[] = [];
		const stderr: string[] = [];
		const out = spyOn(process.stdout, "write").mockImplementation((chunk) => {
			stdout.push(String(chunk));
			return true;
		});
		const err = spyOn(process.stderr, "write").mockImplementation((chunk) => {
			stderr.push(String(chunk));
			return true;
		});
		try {
			setLogStream(process.stderr);
			// The proc.ts warn shapes: err-overload and fields-only.
			log.warn("process pipe cancel failed", new Error("fixture cancel"));
			log.warn("process pipe drain failed", { error: "fixture drain" });
			log.info("ordinary info");
		} finally {
			err.mockRestore();
			out.mockRestore();
		}
		expect(stdout).toEqual([]);
		const records = stderr.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(records.map((record) => record.msg)).toEqual([
			"process pipe cancel failed",
			"process pipe drain failed",
			"ordinary info",
		]);
		expect(records[0]).toMatchObject({ level: "warn", error: "fixture cancel" });
		expect(records[1]).toMatchObject({ level: "warn", error: "fixture drain" });
		expect(lines(target).map((record) => record.msg)).toEqual([
			"process pipe cancel failed",
			"process pipe drain failed",
			"ordinary info",
		]);
	});

	test("null restores default stdout routing", () => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const out = spyOn(process.stdout, "write").mockImplementation((chunk) => {
			stdout.push(String(chunk));
			return true;
		});
		const err = spyOn(process.stderr, "write").mockImplementation((chunk) => {
			stderr.push(String(chunk));
			return true;
		});
		try {
			setLogStream(process.stderr);
			setLogStream(null);
			log.info("back to stdout");
		} finally {
			err.mockRestore();
			out.mockRestore();
		}
		expect(stderr).toEqual([]);
		expect(stdout.map((line) => (JSON.parse(line) as { msg: unknown }).msg)).toEqual([
			"back to stdout",
		]);
	});
});

describe("startup lifecycle evidence", () => {
	test.each<LogLevel>(["debug", "info", "warn", "error"])(
		"known startup events reach stdout and the same file sink at %s",
		(level) => {
			const target = join(tmpHome(), "goblin.log");
			setLogFile(target);
			setLogLevel(level);
			const stdout: string[] = [];
			const writer = spyOn(process.stdout, "write").mockImplementation((chunk) => {
				stdout.push(String(chunk));
				return true;
			});
			try {
				log.debug("ordinary debug");
				log.info("ordinary info");
				// Matching text alone must not turn ordinary info into a bypass.
				log.info("goblin up", { home: "/synthetic" });
				log.info("long polling started");
				log.startup("goblin up", { home: "/synthetic", port: 43210 });
				log.startup("long polling started");
				log.warn("ordinary warn");
				log.error("ordinary error");
			} finally {
				writer.mockRestore();
			}
			expect(readFileSync(target, "utf8")).toBe(stdout.join(""));
			const records = lines(target);
			const ordinary =
				level === "debug"
					? ["ordinary debug", "ordinary info", "goblin up", "long polling started"]
					: level === "info"
						? ["ordinary info", "goblin up", "long polling started"]
						: [];
			expect(records.map((record) => record.msg)).toEqual([
				...ordinary,
				"goblin up",
				"long polling started",
				...(level === "error" ? [] : ["ordinary warn"]),
				"ordinary error",
			]);
			expect(records[ordinary.length]).toMatchObject({
				level: "info",
				msg: "goblin up",
				home: "/synthetic",
				port: 43210,
			});
			expect(records[ordinary.length + 1]).toMatchObject({
				level: "info",
				msg: "long polling started",
			});
		},
	);
});
