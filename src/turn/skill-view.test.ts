import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptMessage } from "../prompt-message.ts";
import type { Message } from "../message.ts";
import { setLogFile } from "../log.ts";
import { SKILL_PART, skillPartDataSchema } from "../skill-part.ts";
import { buildModelView, convertSteeredMessage, type ViewContext } from "./view.ts";

let dirs: string[] = [];
afterEach(() => {
	setLogFile(null);
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
	dirs = [];
});

const user = (id: string, text: string): Message => ({
	id,
	role: "user",
	parts: [{ type: "text", text }],
});

const skillMsg = (id: string, data: unknown, text = "do it"): Message =>
	({
		id,
		role: "user",
		parts: [
			{ type: SKILL_PART, data },
			{ type: "text", text },
		],
	}) as unknown as Message;

const texts = (view: PromptMessage[]): string[] =>
	view.flatMap((m) =>
		typeof m.content === "string"
			? [m.content]
			: m.content.map((p) => (p as { text: string }).text),
	);

const entries = (msgs: Message[]) => msgs.map((m, i) => ({ seq: i + 1, message: m }));

describe("skill part data schema", () => {
	test("catalog names follow the spec rule — 64 chars accepted, longer refused", () => {
		const ok = (name: string) => skillPartDataSchema.safeParse({ name }).success;
		expect(ok("a".repeat(64))).toBe(true);
		expect(ok("a".repeat(65))).toBe(false);
		expect(ok("a".repeat(256))).toBe(false);
	});

	test("an over-long stored name degrades to the placeholder — resolver untouched", async () => {
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: () => {
				throw new Error("resolver must not see malformed data");
			},
		};
		const view = await buildModelView(ctx, {
			entries: entries([skillMsg("s1", { name: "a".repeat(65) })]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		expect(texts(view).join("\n")).toContain("skill invocation could not be rendered");
	});
});

describe("skill invocation in the model view", () => {
	test("an injected skill reports its exact prompt source before it reaches the view", async () => {
		const observed: unknown[] = [];
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: () => ({
				name: "demo",
				body: "wrapped body",
				sourceKey: "/skills/demo/SKILL.md",
				sourceBytes: "exact source bytes",
			}),
			onSource: (...args) => observed.push(args),
		};
		await buildModelView(ctx, {
			entries: entries([skillMsg("s1", { name: "demo" })]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		expect(observed).toEqual([["prompt", "/skills/demo/SKILL.md", "exact source bytes"]]);
	});

	test("marker in every view; body only for the owning seq", async () => {
		const bodyText = "SKILL BODY";
		const seen: string[] = [];
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: (ref) => {
				if (!("name" in ref)) throw new Error("unexpected temp ref");
				seen.push(ref.name);
				return { name: ref.name, body: `wrapped ${bodyText}` };
			},
		};
		const history = [skillMsg("s1", { name: "demo" }), user("u2", "later")];

		const owning = await buildModelView(ctx, {
			entries: entries(history),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		const owningTexts = texts(owning);
		expect(owningTexts).toContain("[skill: demo]");
		const bodyIdx = owningTexts.findIndex((t) => t.includes(bodyText));
		const markerIdx = owningTexts.findIndex((t) => t === "[skill: demo]");
		const laterIdx = owningTexts.indexOf("later");
		expect(bodyIdx).toBeGreaterThan(markerIdx);
		expect(bodyIdx).toBeLessThan(laterIdx);
		expect(seen).toEqual(["demo"]);

		seen.length = 0;
		const later = await buildModelView(ctx, {
			entries: entries(history),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [2],
			assertAuthority: () => {},
		});
		const laterTexts = texts(later);
		expect(laterTexts).toContain("[skill: demo]");
		expect(laterTexts.some((t) => t.includes(bodyText))).toBe(false);
	});

	test("a refused body degrades to the marker alone", async () => {
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: () => ({ name: "gone", body: null }),
		};
		const view = await buildModelView(ctx, {
			entries: entries([skillMsg("s1", { name: "gone" })]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		expect(texts(view)).toContain("[skill: gone]");
	});

	test("malformed part data degrades to a placeholder, not a throw", async () => {
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: () => {
				throw new Error("resolver must not see malformed data");
			},
		};
		const view = await buildModelView(ctx, {
			entries: entries([skillMsg("s1", { nope: true })]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		expect(texts(view).join("\n")).toContain("skill invocation could not be rendered");
	});

	test("temp marker carries the descriptor's name and host", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skillmark-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const { mkdirSync: mkd } = await import("node:fs");
		const cached = join(home, "state", "skillcache", "d".repeat(64), "claude-api", "SKILL.md");
		mkd(join(cached, ".."), { recursive: true });
		writeFileSync(cached, "x");
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: () => ({ name: "claude-api", body: "temp body" }),
		};
		const view = await buildModelView(ctx, {
			entries: entries([
				skillMsg("s1", {
					url: "https://github.com/anthropics/skills/tree/main/skills/claude-api",
					path: cached,
				}),
			]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		const joined = texts(view).join("\n");
		expect(joined).toContain("[temp skill: claude-api (github.com)]");
		expect(joined).toContain("temp body");
	});

	test("steered invocation: the claiming turn owns the body", async () => {
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: (ref) =>
				"name" in ref ? { name: ref.name, body: "steered body" } : { name: "x", body: null },
		};
		const view = await convertSteeredMessage(ctx, skillMsg("st1", { name: "mq" }));
		const joined = texts(view).join("\n");
		expect(joined).toContain("[skill: mq]");
		expect(joined).toContain("steered body");
	});

	test("duplicate message ids cannot re-own a historical skill — seqs, not ids", async () => {
		const calls: Array<{ ref: unknown; includeBody: boolean }> = [];
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: (ref, includeBody) => {
				calls.push({ ref, includeBody });
				return { name: "dup", body: includeBody ? "DUP BODY" : null };
			},
		};
		const history = [skillMsg("dup-id", { name: "dup" }), user("dup-id", "current input")];
		const view = await buildModelView(ctx, {
			entries: entries(history),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [2],
			assertAuthority: () => {},
		});
		const ts = texts(view);
		expect(ts).toContain("[skill: dup]");
		expect(ts.some((t) => t.includes("DUP BODY"))).toBe(false);
		expect(calls).toEqual([{ ref: { name: "dup" }, includeBody: false }]);
	});

	test("a non-user stored data-skill never injects a body even when owned", async () => {
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: (_ref, includeBody) => ({
				name: "planted",
				body: includeBody ? "PLANTED BODY" : null,
			}),
		};
		const assistantWithSkill = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: SKILL_PART, data: { name: "planted" } },
				{ type: "text", text: "reply" },
			],
		} as unknown as Message;
		const view = await buildModelView(ctx, {
			entries: entries([assistantWithSkill]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		const ts = texts(view);
		expect(ts.some((t) => t.includes("PLANTED BODY"))).toBe(false);
	});

	test("ownership survives inserted recall blocks and attachment materialization clones", async () => {
		const ctx: ViewContext = {
			convId: "dm:1",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: () => ({ name: "mq", body: "shifted body" }),
		};
		const invoking = skillMsg("u0", { name: "mq" });
		invoking.parts.push({ type: "data-attachment", data: {} });
		const history = [user("u0", "first"), invoking];
		const withBlock = await buildModelView(ctx, {
			entries: entries(history),
			prior: [{ anchorSeq: 1, content: "memory block rides before its anchor", sourceIds: ["e1"] }],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [2],
			assertAuthority: () => {},
		});
		const joined = texts(withBlock).join("\n");
		expect(joined).toContain("memory block rides before its anchor");
		expect(joined.split("shifted body")).toHaveLength(2);
	});
});

describe("resolveSkillRef (real fs)", () => {
	test("local skill invocation logs only the SKILL.md body byte length", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skill-log-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const skillBody = "café 🐉";
		const skillFile = `---\nname: local-demo\ndescription: d\n---\n${skillBody}`;
		mkdirSync(join(home, "workspace", "skills", "local-demo"), { recursive: true });
		writeFileSync(
			join(home, "workspace", "skills", "local-demo", "SKILL.md"),
			skillFile,
		);
		const logPath = join(home, "goblin.log");
		setLogFile(logPath);
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const ctx: ViewContext = {
			convId: "app:skill-log",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: resolveSkillRef,
		};
		await buildModelView(ctx, {
			entries: entries([skillMsg("s1", { name: "local-demo" })]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		const logged = readFileSync(logPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.find((line) => line.msg === "skill invoked");
		expect(skillBody.length).not.toBe(Buffer.byteLength(skillBody, "utf8"));
		expect(logged).toMatchObject({
			conversation: "app:skill-log",
			skill: "local-demo",
			source: "local",
			bytes: Buffer.byteLength(skillFile, "utf8"),
		});
	});

	test("fetched skill invocation logs its source host", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skill-log-temp-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const digestDir = join(home, "state", "skillcache", "d".repeat(64));
		mkdirSync(join(digestDir, "demo"), { recursive: true });
		const skillBody = "skill 🐉";
		writeFileSync(join(digestDir, "demo", "SKILL.md"), skillBody);
		writeFileSync(
			join(digestDir, "skill.json"),
			JSON.stringify({
				name: "demo",
				description: "d",
				sourceUrl: "https://skills.example.test/catalog/demo",
				fetchedAt: "2026-10-21T00:00:00Z",
				previewed: true,
				verdict: { status: "clean", injection: 0.1, severity: 0.1 },
			}),
		);
		const logPath = join(home, "goblin.log");
		setLogFile(logPath);
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const ctx: ViewContext = {
			convId: "app:temp-skill-log",
			modelRef: "test/model-1",
			tools: {},
			modalities: undefined,
			carries: () => false,
			skillRef: resolveSkillRef,
		};
		await buildModelView(ctx, {
			entries: entries([
				skillMsg("s1", {
					url: "https://github.com/owner/repo/tree/main/demo",
					path: join(digestDir, "demo", "SKILL.md"),
				}),
			]),
			prior: [],
			current: null,
			partial: null,
			summarySeq: null,
			ownedSeqs: [1],
			assertAuthority: () => {},
		});
		const logged = readFileSync(logPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.find((line) => line.msg === "skill invoked");
		expect(logged).toMatchObject({
			conversation: "app:temp-skill-log",
			skill: "demo",
			source: "skills.example.test",
			bytes: Buffer.byteLength(skillBody, "utf8"),
		});
	});

	test("catalog skill reads live; missing degrades to null body", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skillref-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const { mkdirSync } = await import("node:fs");
		mkdirSync(join(home, "workspace", "skills", "mq"), { recursive: true });
		writeFileSync(
			join(home, "workspace", "skills", "mq", "SKILL.md"),
			"---\nname: mq\ndescription: d\n---\nbody here",
		);
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const found = resolveSkillRef({ name: "mq" });
		expect(found.name).toBe("mq");
		expect(found.body).toContain("body here");
		expect(resolveSkillRef({ name: "absent" }).body).toBeNull();
		mkdirSync(join(home, "workspace", "skills", "skipped"), { recursive: true });
		writeFileSync(
			join(home, "workspace", "skills", "skipped", "SKILL.md"),
			"---\nname: other\ndescription: d\n---\nskipped body",
		);
		expect(resolveSkillRef({ name: "skipped" }).body).toBeNull();
		writeFileSync(
			join(home, "workspace", "skills", "mq", "SKILL.md"),
			`---\nname: mq\ndescription: d\n---\n${"x".repeat(20_000)}\nfull-tail`,
		);
		expect(resolveSkillRef({ name: "mq" }).body).toContain("full-tail");
		expect(resolveSkillRef({ name: "../escape" } as never).body).toBeNull();
	});

	test("temp skill refuses an unstamped verdict and rides a stamped one", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skillref2-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const { mkdirSync } = await import("node:fs");
		const digestDir = join(home, "state", "skillcache", "d".repeat(64));
		mkdirSync(join(digestDir, "demo"), { recursive: true });
		writeFileSync(join(digestDir, "demo", "SKILL.md"), "---\nname: demo\ndescription: d\n---\nT");
		const { writeFileSync: wf } = await import("node:fs");
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const ref = {
			url: "https://github.com/o/r/tree/main/demo",
			path: join(digestDir, "demo", "SKILL.md"),
		};
		expect(resolveSkillRef(ref).body).toBeNull();
		wf(
			join(digestDir, "skill.json"),
			JSON.stringify({
				name: "demo",
				description: "d",
				sourceUrl: ref.url,
				fetchedAt: "2026-10-21T00:00:00Z",
				verdict: { status: "unavailable", injection: null, severity: null },
			}),
		);
		const unstamped = resolveSkillRef(ref);
		expect(unstamped.name).toBe("demo");
		expect(unstamped.body).toBeNull();
		wf(
			join(digestDir, "skill.json"),
			JSON.stringify({
				name: "demo",
				description: "d",
				sourceUrl: ref.url,
				fetchedAt: "2026-10-21T00:00:00Z",
				previewed: true,
				verdict: { status: "clean", injection: 0.1, severity: 0.2 },
			}),
		);
		const stamped = resolveSkillRef(ref);
		expect(stamped.body).not.toBeNull();
		expect(stamped.body).toContain(ref.url);
		expect(stamped.body).toContain("injection check: clean");
		expect(stamped.body).toContain(join(digestDir, "demo"));
		expect(stamped.body).toContain("T");
		wf(
			join(digestDir, "skill.json"),
			JSON.stringify({
				name: "demo",
				description: "d",
				sourceUrl: ref.url,
				fetchedAt: "2026-10-21T00:00:00Z",
				previewed: true,
				verdict: { status: "unavailable", injection: null, severity: null },
			}),
		);
		const advisory = resolveSkillRef(ref);
		expect(advisory.body).not.toBeNull();
		expect(advisory.body).toContain("injection check unavailable");
	});

	test("a temp ref naming a support file or sibling dir refuses the body", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skillref4-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const digestDir = join(home, "state", "skillcache", "d".repeat(64));
		mkdirSync(join(digestDir, "demo"), { recursive: true });
		writeFileSync(join(digestDir, "demo", "SKILL.md"), "SCORED");
		writeFileSync(join(digestDir, "demo", "payload.txt"), "UNSCORED");
		mkdirSync(join(digestDir, "sibling"), { recursive: true });
		writeFileSync(join(digestDir, "sibling", "SKILL.md"), "SIBLING");
		writeFileSync(
			join(digestDir, "skill.json"),
			JSON.stringify({
				name: "demo",
				description: "d",
				sourceUrl: "https://github.com/o/r/tree/main/demo",
				fetchedAt: "2026-10-21T00:00:00Z",
				previewed: true,
				verdict: { status: "clean", injection: 0.1, severity: 0.1 },
			}),
		);
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const url = "https://github.com/o/r/tree/main/demo";
		expect(resolveSkillRef({ url, path: join(digestDir, "demo", "payload.txt") }).body).toBeNull();
		expect(resolveSkillRef({ url, path: join(digestDir, "sibling", "SKILL.md") }).body).toBeNull();
		expect(resolveSkillRef({ url, path: join(digestDir, "demo", "SKILL.md") }).body).toContain(
			"SCORED",
		);
	});

	test("a missing descriptor keeps the skill name from its path", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skillref5-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const digestDir = join(home, "state", "skillcache", "d".repeat(64));
		mkdirSync(join(digestDir, "demo"), { recursive: true });
		writeFileSync(join(digestDir, "demo", "SKILL.md"), "---\nname: demo\ndescription: d\n---\nT");
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const ref = {
			url: "https://github.com/o/r/tree/main/demo",
			path: join(digestDir, "demo", "SKILL.md"),
		};
		writeFileSync(
			join(digestDir, "skill.json"),
			JSON.stringify({
				name: "demo",
				description: "d",
				sourceUrl: ref.url,
				fetchedAt: "2026-10-21T00:00:00Z",
				previewed: true,
				verdict: { status: "clean", injection: 0.1, severity: 0.1 },
			}),
		);
		rmSync(join(digestDir, "skill.json"));
		expect(resolveSkillRef(ref)).toEqual({ name: "demo", body: null });
		expect(resolveSkillRef(ref, false)).toEqual({ name: "demo", body: null });
	});

	test("a dot-segment path resolves to the same skill as its canonical path", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skillref6-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const digestDir = join(home, "state", "skillcache", "e".repeat(64));
		mkdirSync(join(digestDir, "demo"), { recursive: true });
		writeFileSync(join(digestDir, "demo", "SKILL.md"), "---\nname: demo\ndescription: d\n---\nT");
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const url = "https://github.com/o/r/tree/main/demo";
		writeFileSync(
			join(digestDir, "skill.json"),
			JSON.stringify({
				name: "demo",
				description: "d",
				sourceUrl: url,
				fetchedAt: "2026-10-21T00:00:00Z",
				previewed: true,
				verdict: { status: "clean", injection: 0.1, severity: 0.1 },
			}),
		);
		const canonical = { url, path: join(digestDir, "demo", "SKILL.md") };
		const dotted = { url, path: `${join(digestDir, "demo")}/./SKILL.md` };
		const dotdot = { url, path: `${join(digestDir, "demo")}/../demo/SKILL.md` };
		expect(resolveSkillRef(dotted)).toEqual(resolveSkillRef(canonical));
		const absentDir = { url, path: `${join(digestDir, "demo")}/absent/../SKILL.md` };
		expect(resolveSkillRef(dotdot)).toEqual(resolveSkillRef(canonical));
		expect(resolveSkillRef(absentDir)).toEqual(resolveSkillRef(canonical));
		rmSync(join(digestDir, "skill.json"));
		expect(resolveSkillRef(dotted)).toEqual({ name: "demo", body: null });
		expect(resolveSkillRef(dotdot)).toEqual({ name: "demo", body: null });
		expect(resolveSkillRef(absentDir)).toEqual({ name: "demo", body: null });
	});

	test("a corrupt descriptor keeps the skill name from its path — the turn survives", async () => {
		const home = mkdtempSync(join(tmpdir(), "goblin-skillref3-"));
		dirs.push(home);
		process.env.GOBLIN_HOME = home;
		const digestDir = join(home, "state", "skillcache", "d".repeat(64));
		mkdirSync(join(digestDir, "demo"), { recursive: true });
		writeFileSync(join(digestDir, "demo", "SKILL.md"), "---\nname: demo\ndescription: d\n---\nT");
		const { resolveSkillRef } = await import("./../agent/skill-inject.ts");
		const ref = {
			url: "https://github.com/o/r/tree/main/demo",
			path: join(digestDir, "demo", "SKILL.md"),
		};
		writeFileSync(join(digestDir, "skill.json"), "{not json");
		expect(resolveSkillRef(ref)).toEqual({ name: "demo", body: null });
		expect(resolveSkillRef(ref, false)).toEqual({ name: "demo", body: null });
		writeFileSync(join(digestDir, "skill.json"), JSON.stringify({ nope: true }));
		expect(resolveSkillRef(ref)).toEqual({ name: "demo", body: null });
	});
});
