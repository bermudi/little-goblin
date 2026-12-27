import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
	readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../message.ts";
import { appendAuthRecord, loadAuthFile } from "../auth.ts";
import { loadConfig, parseConfig } from "../config.ts";
import { openStore } from "../conversation.ts";
import { HindsightClient, HindsightError, type MemoryDocSummary } from "../memory/hindsight.ts";
import type { MemoryContexts } from "../memory/mod.ts";
import { type MemoryQueue, MemoryQueueWorker } from "../memory/queue.ts";
import { resolveSkillProposal, type SkillDecision } from "../skill-decisions.ts";
import { shownFingerprint } from "../skill-fingerprint.ts";
import { listProposedSkills } from "../stateview.ts";
import { SkillSources } from "../skill-provenance.ts";
import { appAddress } from "../conversation-address.ts";
import { handleOperatorRoute, makeOperatorSeams } from "./operator.ts";
import { memoryStatusResponse } from "./operator-memory.ts";
import type { OperatorActor, OperatorDeps } from "./operator-deps.ts";
import type {
	MemoryForgetThreadResponse,
	MemorySavesResponse,
	MemoryStatusResponse,
	OperatorStatusResponse,
} from "./operator-wire.ts";

const ACTOR: OperatorActor = { via: "app" };

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "operator-routes-"));
	process.env.GOBLIN_HOME = home;
});

afterEach(() => {
	delete process.env.GOBLIN_HOME;
	rmSync(home, { recursive: true, force: true });
});

function deps(): OperatorDeps {
	return {
		configRef: {
			current: parseConfig({
				providers: { test: { kind: "codex" } },
				model: "test/m",
				operators: [7],
				allowedUsers: [],
			}),
		},
		onConfigWritten: () => {},
	};
}

function get(tail: string): Promise<Response> {
	return handleOperatorRoute(
		deps(),
		ACTOR,
		new Request(`http://x/${tail}`),
		tail,
		new URL(`http://x/${tail}`),
	) as Promise<Response>;
}

function getWithQuery(tail: string, query: string): Promise<Response> {
	const url = `http://x/${tail}?${query}`;
	return handleOperatorRoute(
		deps(),
		ACTOR,
		new Request(url),
		tail,
		new URL(url),
	) as Promise<Response>;
}

describe("state viewer routes", () => {
	test("skills lists the fixture catalog", () => {
		mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
		writeFileSync(
			join(home, "workspace/skills/weather/SKILL.md"),
			"---\nname: weather\ndescription: forecast\n---\nsun",
		);
		mkdirSync(join(home, "workspace/skills-proposed"), { recursive: true });
		const res = get("skills");
		return res.then(async (r) => {
			expect(r.status).toBe(200);
			const body = (await r.json()) as {
				skills: unknown[];
				proposed: unknown[];
				catalog: Array<{ name: string; manualOnly: boolean; bodyBytes: number }>;
			};
			expect(body.skills.length).toBe(1);
			expect(body.proposed).toEqual([]);
			// The picker's catalog view rides the same response.
			expect(body.catalog).toHaveLength(1);
			expect(body.catalog[0]!.name).toBe("weather");
			expect(body.catalog[0]!.bodyBytes).toBeGreaterThan(0);
		});
	});

	test("skills lists every proposal when one holds an oversized file", async () => {
		mkdirSync(join(home, "workspace/skills-proposed/good"), { recursive: true });
		writeFileSync(
			join(home, "workspace/skills-proposed/good/SKILL.md"),
			"---\nname: good\ndescription: fine\n---\nsmall",
		);
		mkdirSync(join(home, "workspace/skills-proposed/big"));
		writeFileSync(
			join(home, "workspace/skills-proposed/big/SKILL.md"),
			"---\nname: big\ndescription: too big\n---\nsmall",
		);
		writeFileSync(
			join(home, "workspace/skills-proposed/big/big.txt"),
			Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
		);
		const r = await get("skills");
		expect(r.status).toBe(200);
		const body = (await r.json()) as {
			proposed: Array<{ name: string; diff: { files: Array<{ path: string; tooLarge: number | null }> } }>;
		};
		expect(body.proposed.map((p) => p.name)).toEqual(["big", "good"]);
		const big = body.proposed.find((p) => p.name === "big")?.diff?.files.find((f) => f.path === "big.txt");
		expect(big?.tooLarge).toBe(2 * 1024 * 1024 + 1);
	});

	test("skills/file answers 413 in plain words for an oversized file", async () => {
		mkdirSync(join(home, "workspace/skills-proposed/big"), { recursive: true });
		writeFileSync(join(home, "workspace/skills-proposed/big/SKILL.md"), "---\nname: big\n---\nsmall");
		writeFileSync(
			join(home, "workspace/skills-proposed/big/big.txt"),
			Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
		);
		const res = await getWithQuery("skills/file", "origin=proposed&name=big&path=big.txt");
		expect(res.status).toBe(413);
		expect(await res.json()).toEqual({ error: "big.txt is too large to show (2.0 MB)" });
	});

	test("skills/catalog includes manual-only entries", () => {
		mkdirSync(join(home, "workspace/skills/secret"), { recursive: true });
		writeFileSync(
			join(home, "workspace/skills/secret/SKILL.md"),
			"---\nname: secret\ndescription: shh\ndisable-model-invocation: true\n---\nx",
		);
		const res = get("skills");
		return res.then(async (r) => {
			const body = (await r.json()) as {
				catalog: Array<{ name: string; manualOnly: boolean }>;
			};
			expect(body.catalog.map((c) => c.name)).toEqual(["secret"]);
			expect(body.catalog[0]!.manualOnly).toBe(true);
		});
	});

	test("skills/preview fetches, scores, stamps, and answers the card", async () => {
		// Build a canonical tarball fixture — body past the shared
		// checker's default sampling cap, sentinel at the tail, so the
		// gate must see ALL the scored bytes.
		const src = mkdtempSync(join(tmpdir(), "preview-src-"));
		mkdirSync(join(src, "r-main/demo"), { recursive: true });
		const skillBody =
			"---\nname: demo\ndescription: the demo\n---\n" + "pad ".repeat(2500) + "TAIL_SENTINEL";
		writeFileSync(join(src, "r-main/demo/SKILL.md"), skillBody);
		const out = mkdtempSync(join(tmpdir(), "preview-ball-"));
		const proc = Bun.spawn(["tar", "-czf", join(out, "b.tgz"), "r-main"], { cwd: src });
		await proc.exited;
		const ball = await Bun.file(join(out, "b.tgz")).bytes();

		const scoredTexts: string[] = [];
		const d = deps();
		d.skillFetch = {
			gate: {
				decide: (async (text: string) => {
					scoredTexts.push(text);
					return {
						answers: { injection: 0.9, severity: 0.1 },
						tokens: { input: 1, output: 1 },
						latencyMs: 5,
						model: "gate",
					};
				}) as never,
			},
			fetchImpl: (async () => new Response(ball as never)) as unknown as typeof fetch,
		};
		const res = handleOperatorRoute(
			d,
			ACTOR,
			new Request("http://x/skills/preview", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url: "https://github.com/o/r/tree/main/demo" }),
			}),
			"skills/preview",
			new URL("http://x/skills/preview"),
		) as Promise<Response>;
		const r = await res;
		expect(r.status).toBe(200);
		const body = (await r.json()) as {
			name: string;
			verdict: { status: string };
			path: string;
			digest: string;
			cached: boolean;
		};
		expect(body.name).toBe("demo");
		expect(body.verdict.status).toBe("malicious");
		expect(scoredTexts).toEqual([skillBody]);
		expect(body.cached).toBe(false);
		// The verdict was stamped into the cached descriptor.
		const { readFileSync: rf } = await import("node:fs");
		const descriptor = JSON.parse(
			rf(join(home, "state", "skillcache", body.digest, "skill.json"), "utf8"),
		) as { verdict: { status: string } };
		expect(descriptor.verdict.status).toBe("malicious");
		// A re-preview of the stamped cache reuses the first verdict —
		// the gate is not re-run and the card cannot drift from what
		// injection will inject.
		d.skillFetch!.gate = {
			decide: (async () => {
				scoredTexts.push("RE-SCORED");
				return {
					answers: { injection: 0.0, severity: 0.0 },
					tokens: { input: 1, output: 1 },
					latencyMs: 5,
					model: "gate",
				};
			}) as never,
		};
		const r2 = await (handleOperatorRoute(
			d,
			ACTOR,
			new Request("http://x/skills/preview", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url: "https://github.com/o/r/tree/main/demo" }),
			}),
			"skills/preview",
			new URL("http://x/skills/preview"),
		) as Promise<Response>);
		expect(r2.status).toBe(200);
		const body2 = (await r2.json()) as { verdict: { status: string }; cached: boolean };
		expect(body2.verdict.status).toBe("malicious");
		expect(body2.cached).toBe(true);
		expect(scoredTexts).toEqual([skillBody]);
		rmSync(src, { recursive: true, force: true });
		rmSync(out, { recursive: true, force: true });
	});

	test("skills/preview says whether the site was down or the address was wrong", async () => {
		const d = deps();
		d.skillFetch = {
			gate: {} as never,
			fetchImpl: (async () => {
				throw new Error("no route");
			}) as unknown as typeof fetch,
		};
		const preview = (url: string) =>
			handleOperatorRoute(
				d,
				ACTOR,
				new Request("http://x/skills/preview", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ url }),
				}),
				"skills/preview",
				new URL("http://x/skills/preview"),
			);
		expect((await preview("https://github.com/o/r/tree/main/demo"))?.status).toBe(502);
		expect((await preview("https://example.com/o/r"))?.status).toBe(422);
	});

	test("a search that is too long says so in the log and memory views", async () => {
		const log = await (await getWithQuery("log", `q=${"x".repeat(301)}`)).json();
		expect(log).toEqual({ error: "Search is too long" });
		for (const tail of ["memory/saves", "memory/documents"]) {
			const base = deps();
			const d = {
				...base,
				configRef: { current: { ...base.configRef.current, memory: {} as never } },
				memory: { client: {} as never } as never,
			};
			const res = await handleOperatorRoute(d, ACTOR, new Request(`http://x/${tail}`), tail, new URL(`http://x/${tail}?q=${"x".repeat(257)}`));
			expect(await res?.json()).toEqual({ error: "Search is too long" });
		}
	});

	test("a skill link that is not an https address says so in plain words", async () => {
		const d = deps();
		d.skillFetch = { gate: {} as never };
		for (const url of ["github.com/o/r", "http://github.com/o/r", `https://github.com/o/${"r".repeat(2100)}`]) {
			const res = await handleOperatorRoute(
				d,
				ACTOR,
				new Request("http://x/skills/preview", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ url }),
				}),
				"skills/preview",
				new URL("http://x/skills/preview"),
			);
			expect(await res?.json()).toEqual({ error: "Paste the skill's full GitHub address, starting with https://." });
		}
	});

	test("skills/preview without the gate is 503", async () => {
		const res = handleOperatorRoute(
			deps(),
			ACTOR,
			new Request("http://x/skills/preview", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url: "https://github.com/o/r/tree/main/demo" }),
			}),
			"skills/preview",
			new URL("http://x/skills/preview"),
		) as Promise<Response>;
		expect((await res).status).toBe(503);
	});

	test("skills/file serves SKILL.md and rejects a bad name", async () => {
		mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
		writeFileSync(join(home, "workspace/skills/weather/SKILL.md"), "content");
		const ok = await getWithQuery("skills/file", "name=weather");
		expect(ok.status).toBe(200);
		expect(((await ok.json()) as { content: string }).content).toBe("content");
		const bad = await getWithQuery("skills/file", "name=../secret");
		expect(bad.status).toBe(400);
		const missing = await getWithQuery("skills/file", "name=nope");
		expect(missing.status).toBe(404);
	});

	test("skills/file serves dotfiles and __dunder__ names the listing exposes", async () => {
		mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
		writeFileSync(join(home, "workspace/skills/weather/.gitignore"), "node_modules");
		writeFileSync(join(home, "workspace/skills/weather/__init__.py"), "# pkg");
		for (const path of [".gitignore", "__init__.py"]) {
			const res = await getWithQuery("skills/file", `name=weather&path=${path}`);
			expect(res.status).toBe(200);
		}
	});

	test("skills/file still refuses traversal shaped like a dotfile", async () => {
		mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
		writeFileSync(join(home, "workspace/skills/weather/SKILL.md"), "content");
		for (const path of ["..hidden", ".dot/..", "a/../../x"]) {
			const res = await getWithQuery("skills/file", `name=weather&path=${path}`);
			expect([400, 404]).toContain(res.status);
		}
	});

	test("skills/file rejects a path that escapes", async () => {
		mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
		writeFileSync(join(home, "workspace/skills/weather/SKILL.md"), "content");
		const res = await getWithQuery("skills/file", "name=weather&path=../../../goblin.json5");
		expect([400, 404]).toContain(res.status);
	});

	test("skills/file round-trips ordinary spaced, dotted and Unicode names", async () => {
		const name = "my skill 日本語";
		const files: Record<string, string> = {
			"SKILL.md": "main",
			"reference guide.md": "spaced",
			"ref/(notes).md": "parens",
			"ref/guide-日本語.md": "unicode",
			".hidden.md": "dotfile",
			"file..name.md": "double-dot substring",
		};
		for (const origin of ["skills", "skills-proposed"]) {
			for (const p of Object.keys(files)) {
				mkdirSync(join(home, "workspace", origin, name, join(p, "..")), { recursive: true });
				writeFileSync(join(home, "workspace", origin, name, p), `${origin}:${p}`);
			}
		}
		const urlFor = (origin: string, path: string) =>
			`origin=${origin}&name=${encodeURIComponent(name)}&path=${encodeURIComponent(path)}`;
		for (const [p] of Object.entries(files)) {
			const installed = await getWithQuery("skills/file", urlFor("skills", p));
			expect(installed.status, `skills ${p}`).toBe(200);
			expect(((await installed.json()) as { content: string }).content).toBe(`skills:${p}`);
			const proposed = await getWithQuery("skills/file", urlFor("proposed", p));
			expect(proposed.status, `proposed ${p}`).toBe(200);
			expect(((await proposed.json()) as { content: string }).content).toBe(`skills-proposed:${p}`);
		}
	});

	test("skills/file still rejects traversal, absolute, backslash and NUL", async () => {
		mkdirSync(join(home, "workspace/skills/weather"), { recursive: true });
		writeFileSync(join(home, "workspace/skills/weather/SKILL.md"), "content");
		for (const query of [
			"name=weather&path=../secret",
			"name=weather&path=a/../../x",
			"name=weather&path=/etc/passwd",
			"name=weather&path=a%5C..%5Cx",
			"name=weather&path=a%00b",
			"name=weather&path=dir/../SKILL.md",
			"name=weather&path=dir//file.md",
			"name=weather&path=trailing/",
			"name=weather&path=.",
			"name=weather&path=..",
			"name=.&path=SKILL.md",
			"name=..&path=SKILL.md",
			"name=a/b&path=SKILL.md",
			"name=a%5Cb&path=SKILL.md",
			"name=a%00b&path=SKILL.md",
		]) {
			const res = await getWithQuery("skills/file", query);
			expect(res.status, query).toBe(400);
		}
	});

	test("identity serves null contents for missing files", async () => {
		mkdirSync(join(home, "workspace"), { recursive: true });
		writeFileSync(join(home, "workspace/SOUL.md"), "# soul");
		const res = await get("identity");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { files: Array<{ name: string; content: string | null }> };
		expect(body.files.find((f) => f.name === "SOUL.md")?.content).toBe("# soul");
		expect(body.files.find((f) => f.name === "USER.md")?.content).toBeNull();
	});

	test("log validates its params and tails the fixture log", async () => {
		mkdirSync(join(home, "state"), { recursive: true });
		writeFileSync(
			join(home, "state/goblin.log"),
			[
				JSON.stringify({ ts: "t1", level: "info", msg: "a" }),
				JSON.stringify({ ts: "t2", level: "error", msg: "b" }),
				"",
			].join("\n"),
		);
		const ok = await getWithQuery("log", "limit=1&level=error");
		expect(ok.status).toBe(200);
		const body = (await ok.json()) as { lines: Array<{ msg: string }>; truncated: boolean };
		expect(body.lines.map((l) => l.msg)).toEqual(["b"]);
		expect(body.truncated).toBe(false);
		const badLimit = await getWithQuery("log", "limit=0");
		expect(badLimit.status).toBe(400);
		const badLevel = await getWithQuery("log", "level=loud");
		expect(badLevel.status).toBe(400);
		const longQ = await getWithQuery("log", `q=${"a".repeat(301)}`);
		expect(longQ.status).toBe(400);
		const atCap = await getWithQuery("log", `q=${"a".repeat(300)}`);
		expect(atCap.status).toBe(200);
	});

	test("log takes blank filters as none, filters by text and caps the page", async () => {
		mkdirSync(join(home, "state"), { recursive: true });
		writeFileSync(
			join(home, "state/goblin.log"),
			[
				JSON.stringify({ ts: "t1", level: "info", msg: "apple" }),
				JSON.stringify({ ts: "t2", level: "error", msg: "pear" }),
				"",
			].join("\n"),
		);
		const blank = await getWithQuery("log", "level=&q=");
		expect(blank.status).toBe(200);
		expect(((await blank.json()) as { lines: unknown[] }).lines).toHaveLength(2);
		const some = (await (await getWithQuery("log", "q=apple")).json()) as { lines: Array<{ msg: string }> };
		expect(some.lines.map((l) => l.msg)).toEqual(["apple"]);
		expect((await getWithQuery("log", "limit=1001")).status).toBe(400);
		expect((await getWithQuery("log", "limit=1000")).status).toBe(200);
	});

	test("an attachment that is hidden or too large is refused, not served", async () => {
		const dir = join(home, "workspace/attachments");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, ".hidden"), "x");
		writeFileSync(join(dir, "huge.bin"), "");
		truncateSync(join(dir, "huge.bin"), 32 * 1024 * 1024 + 1);
		expect((await getWithQuery("attachments/file", "name=.hidden")).status).toBe(400);
		expect((await getWithQuery("attachments/file", "name=huge.bin")).status).toBe(413);
	});

	test("attachments serves bytes with a content type", async () => {
		mkdirSync(join(home, "workspace/attachments"), { recursive: true });
		writeFileSync(join(home, "workspace/attachments/pic.png"), "PNG");
		const list = await get("attachments");
		expect(list.status).toBe(200);
		const file = await getWithQuery("attachments/file", "name=pic.png");
		expect(file.status).toBe(200);
		expect(file.headers.get("content-type")).toBe("image/png");
		expect(await file.text()).toBe("PNG");
		const bad = await getWithQuery("attachments/file", "name=..%2Fpic.png");
		expect(bad.status).toBe(400);
	});

	test("attachments with ordinary special names serve with inert headers", async () => {
		mkdirSync(join(home, "workspace/attachments"), { recursive: true });
		for (const [name, bytes] of [
			["my report.zip", "ZIP"],
			["file..name.txt", "TXT"],
			["日本語.txt", "JP"],
		] as const) {
			writeFileSync(join(home, "workspace/attachments", name), bytes);
			const res = await getWithQuery("attachments/file", `name=${encodeURIComponent(name)}`);
			expect(res.status, name).toBe(200);
			expect(res.headers.get("content-disposition")).toBe("attachment");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(res.headers.get("content-security-policy")).toBe("sandbox");
			expect(await res.text()).toBe(bytes);
		}
	});

	test("non-GET is refused on every state viewer route", async () => {
		for (const tail of ["skills", "attachments", "identity", "log"]) {
			const res = await handleOperatorRoute(
				deps(),
				ACTOR,
				new Request(`http://x/${tail}`, { method: "POST" }),
				tail,
				new URL(`http://x/${tail}`),
			);
			expect(res?.status).toBe(405);
		}
	});
});

describe("the seams the server wires into the operator routes", () => {
	function wired(store: ReturnType<typeof openStore>): OperatorDeps {
		const file = join(home, "auth.jsonl");
		const seams = makeOperatorSeams({
			store,
			historyChanged: () => {},
			memory: {
				config: undefined,
				surfaces: { client: { target: "bank" } },
			} as unknown as Parameters<typeof makeOperatorSeams>[0]["memory"],
			programs: undefined as never,
			delegations: null,
			skillSources: undefined as never,
			auth: loadAuthFile(file),
			paths: {
				auth: () => file,
				skills: () => join(home, "skills"),
				skillsProposed: () => join(home, "proposed"),
				skillsArchive: () => join(home, "archive"),
				skillUsage: () => join(home, "usage.json"),
				workspace: () => join(home, "workspace"),
			},
			version: "test",
			startedAt: "2026-01-01T00:00:00Z",
			restartHints: () => [],
		});
		return { ...deps(), ...seams };
	}

	test("a key stored from Settings works at once and is still there after a restart", async () => {
		const store = openStore(join(home, "goblin.sqlite"));
		try {
			const d = wired(store);
			d.secrets!.store("groq", "gsk_test");
			expect(d.secrets!.has("groq")).toBe(true);
			expect(d.authNames!()).toContain("groq");
			expect(await loadAuthFile(join(home, "auth.jsonl")).resolve("groq")).toBe("gsk_test");
		} finally {
			store.close();
		}
	});

	test("renaming a service carries a chat's own model pick along", () => {
		const store = openStore(join(home, "goblin.sqlite"));
		try {
			const d = wired(store);
			const before = d.configRef.current;
			const chat = store.resolve(appAddress("pinned"), join(home, "workspace"), before);
			store.setMeta(chat.id, { model: "test/own" });
			const after = parseConfig({
				providers: { primary: { kind: "codex" } },
				model: "primary/m",
				operators: [7],
				allowedUsers: [],
			});
			d.commitConfig!(before, after, { test: "primary" }, () => {});
			expect(store.get(chat.id)?.model).toBe("primary/own");
		} finally {
			store.close();
		}
	});

	test("a chat title reaches the memory page on one line", () => {
		const store = openStore(join(home, "goblin.sqlite"));
		try {
			const d = wired(store);
			const chat = store.resolve(appAddress("titled"), join(home, "workspace"), d.configRef.current);
			store.setMeta(chat.id, { title: "Garden\nnotes" });
			expect(d.memory!.conversationTitle!(chat.id)).toEqual({ title: "Garden notes" });
			expect(d.memory!.conversationTitle!("app/never")).toBeNull();
		} finally {
			store.close();
		}
	});
});

describe("status route", () => {
	test("reports uptime in seconds and counts what is on, not only what exists", async () => {
		const d = deps();
		d.service = {
			version: "v",
			startedAt: new Date(Date.now() - 90_000).toISOString(),
			restartHints: () => ["restart to apply http"],
		};
		d.programs = {
			list: () => [{ enabled: true }, { enabled: false }],
		} as unknown as NonNullable<OperatorDeps["programs"]>;
		d.delegations = {
			list: () => [{}, {}, {}],
			active: () => [{}],
		} as unknown as NonNullable<OperatorDeps["delegations"]>;
		d.memoryParkedForgets = () => 2;
		const res = await handleOperatorRoute(d, ACTOR, new Request("http://x/status"), "status", new URL("http://x/status"));
		const body = (await res?.json()) as OperatorStatusResponse;
		expect(body.uptimeSec).toBeGreaterThanOrEqual(90);
		expect(body.uptimeSec).toBeLessThan(600);
		expect(body.programs).toEqual({ total: 2, enabled: 1 });
		expect(body.delegations).toEqual({ total: 3, active: 1 });
		expect(body.restartHints).toEqual(["restart to apply http"]);
		expect(body.memory.deleting).toBe(2);
	});
});

describe("skills/decide route", () => {
	function postDecide(body: unknown, deps: OperatorDeps = decideDeps()): Promise<Response> {
		return handleOperatorRoute(
			deps,
			ACTOR,
			new Request("http://x/skills/decide", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: typeof body === "string" ? body : JSON.stringify(body),
			}),
			"skills/decide",
			new URL("http://x/skills/decide"),
		) as Promise<Response>;
	}

	function decideDeps(outcome?: SkillDecision): OperatorDeps {
		return {
			...deps(),
			skillDecisions: {
				fingerprint: () => null,
				decide: () => outcome ?? { action: "install", ok: true, replaced: false },
			},
		};
	}

	test("an install decision returns the applied outcome", async () => {
		const res = await postDecide({ name: "smoke-test", action: "install" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			ok: true,
			skill: "smoke-test",
			action: "install",
			replaced: false,
			state: "installed",
		});
	});

	test("a discard reports state gone; a replaced install says so", async () => {
		const gone = await postDecide(
			{ name: "smoke-test", action: "discard" },
			decideDeps({ action: "discard", ok: true }),
		);
		expect(((await gone.json()) as { state: string }).state).toBe("gone");
		const swapped = await postDecide(
			{ name: "smoke-test", action: "install" },
			decideDeps({ action: "install", ok: true, replaced: true }),
		);
		expect(((await swapped.json()) as { replaced: boolean }).replaced).toBe(true);
	});

	test("a discard Goblin may not do answers 409 with a plain reason, not 500", async () => {
		const proposed = join(home, "workspace/skills-proposed/smoke-test");
		mkdirSync(proposed, { recursive: true });
		writeFileSync(join(proposed, "SKILL.md"), "---\nname: smoke-test\ndescription: smoke\n---\n# smoke");
		const d: OperatorDeps = {
			...deps(),
			skillDecisions: {
				fingerprint: () => null,
				decide: (skill, action) =>
					resolveSkillProposal(
						{
							workspaceDir: join(home, "workspace"),
							skillsDir: join(home, "workspace/skills"),
							proposedDir: join(home, "workspace/skills-proposed"),
						},
						skill,
						action,
					),
			},
		};
		try {
			chmodSync(proposed, 0o000);
			const res = await postDecide({ name: "smoke-test", action: "discard" }, d);
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({
				error: "Can't discard smoke-test: permission denied on smoke-test. Fix its permissions, then try again.",
			});
			expect(readdirSync(join(home, "workspace/skills-proposed"))).toEqual(["smoke-test"]);
		} finally {
			chmodSync(proposed, 0o755);
		}
	});

	test("gone proposals 404; conflicts 409; the unwired seam 503s", async () => {
		const gone = await postDecide(
			{ name: "smoke-test", action: "install" },
			decideDeps({ action: "install", ok: false, reason: "gone" }),
		);
		expect(gone.status).toBe(404);
		const conflict = await postDecide(
			{ name: "smoke-test", action: "install" },
			decideDeps({ action: "install", ok: false, reason: "live skill is a symlink" }),
		);
		expect(conflict.status).toBe(409);
		const unwired = await postDecide({ name: "smoke-test", action: "install" }, deps());
		expect(unwired.status).toBe(503);
	});

	test("bad methods, bodies, names and actions get typed refusals", async () => {
		const get = await handleOperatorRoute(
			decideDeps(),
			ACTOR,
			new Request("http://x/skills/decide"),
			"skills/decide",
			new URL("http://x/skills/decide"),
		);
		expect(get?.status).toBe(405);
		expect((await postDecide("not json{")).status).toBe(400);
		expect((await postDecide({ name: "Bad_Name", action: "install" })).status).toBe(422);
		expect((await postDecide({ name: "fine-name", action: "maybe" })).status).toBe(422);
	});

	test("a draft that changed after it was listed is not installed", async () => {
		const proposedDir = join(home, "workspace/skills-proposed");
		const skillsDir = join(home, "workspace/skills");
		const draft = join(proposedDir, "smoke-test/SKILL.md");
		mkdirSync(join(proposedDir, "smoke-test"), { recursive: true });
		writeFileSync(draft, "---\nname: smoke-test\ndescription: smoke\n---\nshown");
		const shown = listProposedSkills(skillsDir, proposedDir)[0]!.fingerprint;
		writeFileSync(draft, "---\nname: smoke-test\ndescription: smoke\n---\nnever shown");
		const d: OperatorDeps = {
			...deps(),
			skillDecisions: {
				fingerprint: (skill) => shownFingerprint(proposedDir, skill),
				decide: (skill, action) =>
					resolveSkillProposal(
						{ workspaceDir: join(home, "workspace"), skillsDir, proposedDir },
						skill,
						action,
					),
			},
		};
		for (const body of [
			{ name: "smoke-test", action: "install", fingerprint: shown },
			{ name: "smoke-test", action: "discard", fingerprint: shown },
			{ name: "smoke-test", action: "install" },
		]) {
			const res = await postDecide(body, d);
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({
				error: "This draft changed after you opened it, so nothing was done. Read it again, then decide.",
			});
		}
		expect(existsSync(join(skillsDir, "smoke-test"))).toBe(false);
		const fresh = listProposedSkills(skillsDir, proposedDir)[0]!.fingerprint;
		const res = await postDecide({ name: "smoke-test", action: "install", fingerprint: fresh }, d);
		expect(res.status).toBe(200);
		expect(readFileSync(join(skillsDir, "smoke-test/SKILL.md"), "utf8")).toContain("never shown");
	});

	test("the seam composes the real disk move plus the history event", async () => {
		mkdirSync(join(home, "workspace/skills-proposed/smoke-test"), { recursive: true });
		writeFileSync(join(home, "workspace/skills-proposed/smoke-test/SKILL.md"), "---\nname: smoke-test\ndescription: smoke\n---\n# smoke");
		const appended: { conversation: string; text: string }[] = [];
		const d: OperatorDeps = {
			...deps(),
			skillDecisions: {
				fingerprint: () => null,
				decide: (skill, action) =>
					resolveSkillProposal(
						{
							workspaceDir: join(home, "workspace"),
							skillsDir: join(home, "workspace/skills"),
							proposedDir: join(home, "workspace/skills-proposed"),
							forSkill: (s) => [
								{
									skill: s,
									conversationId: "app/learned-here",
									kind: "reviewer",
									reviewId: null,
									firstAt: "2026-10-17T00:00:00Z",
									lastAt: "2026-10-17T00:00:00Z",
								},
							],
							store: {
								append: (id: string, messages: Message[]) => {
									appended.push({
										conversation: id,
										text: (messages[0]!.parts[0] as { text: string }).text,
									});
								},
							},
						},
						skill,
						action,
					),
			},
		};
		const res = await postDecide({ name: "smoke-test", action: "install" }, d);
		expect(res.status).toBe(200);
		expect(existsSync(join(home, "workspace/skills/smoke-test/SKILL.md"))).toBe(true);
		expect(appended).toEqual([
			{
				conversation: "app/learned-here",
				text: "skill proposal resolved: smoke-test — installed",
			},
		]);
	});
});

describe("skills/forget-thread route", () => {
	function skillsDeps(): {
		d: OperatorDeps;
		sources: SkillSources;
		store: ReturnType<typeof openStore>;
	} {
		const store = openStore(join(home, "goblin.sqlite"));
		const sources = new SkillSources(store.db);
		const d: OperatorDeps = {
			...deps(),
			skillSources: {
				forgetConversation: (conversationId: string) => sources.forgetConversation(conversationId),
				forConversation: (conversationId: string) => sources.forConversation(conversationId),
				managedNames: () => sources.managedNames(),
				skillsDir: join(home, "workspace/skills"),
				proposedDir: join(home, "workspace/skills-proposed"),
				usagePath: join(home, "state/skill-usage.json"),
				archiveDir: join(home, "workspace/skills-archive"),
			},
		};
		return { d, sources, store };
	}

	function postSkillsForget(body: unknown, d: OperatorDeps): Promise<Response | null> {
		return handleOperatorRoute(
			d,
			ACTOR,
			new Request("http://x/skills/forget-thread", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: typeof body === "string" ? body : JSON.stringify(body),
			}),
			"skills/forget-thread",
			new URL("http://x/skills/forget-thread"),
		);
	}

	test("forgets only the named thread's provenance rows", async () => {
		const { d, sources, store } = skillsDeps();
		try {
			sources.record("app/1", "demo", "reviewer");
			sources.record("app/1", "smoke-test", "turn");
			sources.record("dm:1", "demo", "reviewer");
			const res = await postSkillsForget({ conversation: "app/1" }, d);
			expect(res?.status).toBe(200);
			expect(await res?.json()).toEqual({ ok: true, removed: 2 });
			expect(sources.forConversation("app/1")).toEqual([]);
			expect(sources.forConversation("dm:1")).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	test("bad methods and bodies get typed refusals; the unwired seam 503s", async () => {
		const get = await handleOperatorRoute(
			deps(),
			ACTOR,
			new Request("http://x/skills/forget-thread"),
			"skills/forget-thread",
			new URL("http://x/skills/forget-thread"),
		);
		expect(get?.status).toBe(405);
		const { d, store } = skillsDeps();
		try {
			expect((await postSkillsForget("not json{", d))?.status).toBe(400);
			expect((await postSkillsForget({ conversation: "" }, d))?.status).toBe(422);
			expect((await postSkillsForget({ conversation: "a".repeat(257) }, d))?.status).toBe(422);
		} finally {
			store.close();
		}
		expect((await postSkillsForget({ conversation: "app/1" }, deps()))?.status).toBe(503);
	});
});

describe("secrets route", () => {
	function secretsDeps(): OperatorDeps {
		const file = join(home, "auth.jsonl");
		const store = loadAuthFile(file);
		return {
			...deps(),
			secrets: {
				has: (n) => store.has(n),
				isCommand: (n) => store.isCommand(n),
				store: (n, v) => {
					appendAuthRecord(file, n, v);
					store.put(n, v);
				},
			},
		};
	}

	function postSecret(body: unknown): Promise<Response | null> {
		return handleOperatorRoute(
			secretsDeps(),
			ACTOR,
			new Request("http://x/secrets", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			"secrets",
			new URL("http://x/secrets"),
		);
	}

	test("a key stores as a literal record and resolves live", async () => {
		const res = await postSecret({ name: "groq", value: "gsk_test" });
		expect(res?.status).toBe(200);
		expect(await res?.json()).toEqual({ ok: true, name: "groq", replaced: false });
		const file = join(home, "auth.jsonl");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(await loadAuthFile(file).resolve("groq")).toBe("gsk_test");
	});

	test("a !-led value is refused — command records stay hand-edited", async () => {
		const res = await postSecret({ name: "evil", value: "!cat /etc/passwd" });
		expect(res?.status).toBe(422);
		expect(existsSync(join(home, "auth.jsonl"))).toBe(false);
	});

	test("a command record's name is refused, a literal's rotates", async () => {
		writeFileSync(join(home, "auth.jsonl"), '{"name":"k","value":"!pass-keys get p k"}\n');
		chmodSync(join(home, "auth.jsonl"), 0o600);
		const refused = await postSecret({ name: "k", value: "x" });
		expect(refused?.status).toBe(409);
		const ok = await postSecret({ name: "lit", value: "v1" });
		expect(ok?.status).toBe(200);
		const rotated = await postSecret({ name: "lit", value: "v2" });
		expect(await rotated?.json()).toEqual({ ok: true, name: "lit", replaced: true });
		expect(await loadAuthFile(join(home, "auth.jsonl")).resolve("lit")).toBe("v2");
	});

	test("a pasted key loses its padding, and padding cannot smuggle a command", async () => {
		expect((await postSecret({ name: "groq", value: "  gsk_test\n" }))?.status).toBe(200);
		expect(await loadAuthFile(join(home, "auth.jsonl")).resolve("groq")).toBe("gsk_test");
		expect((await postSecret({ name: "evil", value: "  !true" }))?.status).toBe(422);
		expect(loadAuthFile(join(home, "auth.jsonl")).has("evil")).toBe(false);
	});

	test("a key that cannot be saved says why in plain words", async () => {
		const said = async (body: unknown) => ((await (await postSecret(body))?.json()) as { error: string }).error;
		expect(await said({ name: "z.ai", value: "k" }))
			.toBe("A key can only be saved under a name of up to 64 letters, digits, - and _. Rename the service.");
		expect(await said({ name: "groq", value: "k".repeat(4097) })).toBe("A key can be at most 4096 characters.");
	});

	test("bad names and bodies get typed refusals; unwired seam 503s", async () => {
		expect((await postSecret({ name: "bad name!", value: "x" }))?.status).toBe(422);
		expect((await postSecret({ name: "k", value: "" }))?.status).toBe(422);
		expect((await postSecret({ name: "k" }))?.status).toBe(422);
		const noSeam = await handleOperatorRoute(
			deps(),
			ACTOR,
			new Request("http://x/secrets", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
			"secrets",
			new URL("http://x/secrets"),
		);
		expect(noSeam?.status).toBe(503);
	});
});

describe("config save", () => {
	async function postConfig(d: OperatorDeps, body: unknown): Promise<Response | null> {
		const view = await handleOperatorRoute(
			d,
			ACTOR,
			new Request("http://x/config"),
			"config",
			new URL("http://x/config"),
		);
		const etag = view?.headers.get("etag") ?? "";
		return handleOperatorRoute(
			d,
			ACTOR,
			new Request("http://x/config", {
				method: "POST",
				headers: { "content-type": "application/json", "if-match": etag },
				body: JSON.stringify(body),
			}),
			"config",
			new URL("http://x/config"),
		);
	}

	test.each([
		["vision", { model: "new/m" }],
		["image", { model: "new/m" }],
		["transcription", { kind: "openai", auth: "speech" }],
	] as const)(
		"first-time %s enablement accepts and persists its supplied block",
		async (key, block) => {
			const d = deps();
			expect(d.configRef.current[key]).toBeUndefined();
			expect(d.configRef.current.parked?.[key]).toBeUndefined();
			// Models may name a provider added by the same save: validation
			// must see the resulting config, not just the incumbent.
			const res = await postConfig(d, {
				providers: {
					...d.configRef.current.providers,
					new: { kind: "openai-compatible", baseUrl: "https://example.com/v1", auth: "new" },
				},
				capabilities: { [key]: true },
				[key]: block,
			});
			expect(res?.status).toBe(200);
			expect(d.configRef.current[key]).toMatchObject(block);
			expect(loadConfig()?.[key]).toEqual(d.configRef.current[key]);
			expect(d.configRef.current.parked?.[key]).toBeUndefined();
		},
	);

	test("image size survives an off save and re-enable without a supplied size", async () => {
		const d = deps();
		d.configRef.current = parseConfig({
			...d.configRef.current,
			providers: {
				test: {
					kind: "openai-compatible",
					baseUrl: "https://example.com/v1",
					auth: "test",
				},
			},
			image: { model: "test/m", size: "1024x1536" },
		});
		const save = async (body: unknown) => {
			const view = await handleOperatorRoute(
				d,
				ACTOR,
				new Request("http://x/config"),
				"config",
				new URL("http://x/config"),
			);
			const etag = view?.headers.get("etag") ?? "";
			return handleOperatorRoute(
				d,
				ACTOR,
				new Request("http://x/config", {
					method: "POST",
					headers: { "content-type": "application/json", "if-match": etag },
					body: JSON.stringify(body),
				}),
				"config",
				new URL("http://x/config"),
			);
		};

		expect((await save({ capabilities: { image: false }, image: "" }))?.status).toBe(200);
		expect(d.configRef.current.image).toBeUndefined();
		expect(d.configRef.current.parked?.image).toEqual({
			model: "test/m",
			size: "1024x1536",
		});

		expect(
			(await save({ capabilities: { image: true }, image: { model: "test/m" } }))?.status,
		).toBe(200);
		expect(d.configRef.current.image).toEqual({ model: "test/m", size: "1024x1536" });
		expect(d.configRef.current.parked?.image).toBeUndefined();
	});

	test.each([
		["vision", { model: "missing/m" }, "vision"],
		["image", { model: "test/m" }, "image"],
		["transcription", { kind: "not-an-engine" }, "transcription"],
	] as const)(
		"first-time %s enablement validates its supplied block before writing",
		async (key, block, error) => {
			const d = deps();
			const before = d.configRef.current;
			const res = await postConfig(d, { capabilities: { [key]: true }, [key]: block });
			expect(res?.status).toBe(422);
			const detail = (await res?.json()) as { error: string };
			expect(detail.error).toContain(error);
			expect(detail.error).not.toContain("pick an engine/model");
			expect(d.configRef.current).toBe(before);
			expect(loadConfig()).toBeNull();
		},
	);

	test.each(["vision", "image", "transcription"] as const)(
		"first-time %s enablement still requires a block",
		async (key) => {
			const d = deps();
			const res = await postConfig(d, { capabilities: { [key]: true } });
			expect(res?.status).toBe(422);
			expect((await res?.json()) as { error: string }).toHaveProperty(
				"error",
				expect.stringContaining("pick an engine/model"),
			);
			expect(d.configRef.current[key]).toBeUndefined();
			expect(loadConfig()).toBeNull();
		},
	);

	test("the write persists the rung the model's ladder can express", async () => {
		const d = deps();
		const res = await postConfig(d, { model: "test/glm-5.3", thinking: "xhigh" });
		expect(res?.status).toBe(200);
		// glm-5.3's ladder is low|high|max — xhigh lands where the wire
		// clamp would send it, and the pinned telegram pair (its own
		// model, where medium is real) is untouched.
		expect(d.configRef.current.model).toBe("test/glm-5.3");
		expect(d.configRef.current.thinking).toBe("max");
		expect(d.configRef.current.telegram).toMatchObject({
			model: "test/m",
			thinking: "medium",
		});
		// "off" on a forced-thinking model lands on its floor.
		expect((await postConfig(d, { thinking: "off" }))?.status).toBe(200);
		expect(d.configRef.current.thinking).toBe("low");
		// The telegram pin clamps against its own model's ladder too.
		expect(
			(await postConfig(d, { telegram: { model: "test/glm-5.3", thinking: "xhigh" } }))?.status,
		).toBe(200);
		expect(d.configRef.current.telegram).toMatchObject({
			model: "test/glm-5.3",
			thinking: "max",
		});
	});

	test("pickerModels rides the settings body; omitting it preserves curation", async () => {
		const d = deps();
		// The never-curated save doesn't materialize the field — the saved
		// file keeps offering the whole catalog.
		expect((await postConfig(d, { model: "test/m", thinking: "medium" }))?.status).toBe(200);
		expect(d.configRef.current.pickerModels).toBeUndefined();
		// Curating persists, and a later save without the key keeps it —
		// the whole-file merge only overlays what the body names.
		expect((await postConfig(d, { pickerModels: ["test/m", "test/custom"] }))?.status).toBe(200);
		expect(d.configRef.current.pickerModels).toEqual(["test/m", "test/custom"]);
		expect((await postConfig(d, { thinking: "low" }))?.status).toBe(200);
		expect(d.configRef.current.pickerModels).toEqual(["test/m", "test/custom"]);
		// Disable all is an explicit empty list — falsy but meaningful,
		// the write must not collapse it.
		expect((await postConfig(d, { pickerModels: [] }))?.status).toBe(200);
		expect(d.configRef.current.pickerModels).toEqual([]);
		// The custom inventory follows the same omit-when-empty rule.
		expect(d.configRef.current.customModels).toBeUndefined();
		expect((await postConfig(d, { customModels: ["test/custom"] }))?.status).toBe(200);
		expect(d.configRef.current.customModels).toEqual(["test/custom"]);
		expect((await postConfig(d, { thinking: "off" }))?.status).toBe(200);
		expect(d.configRef.current.customModels).toEqual(["test/custom"]);
	});

	test("provider removal under a disabled telegram keeps its pin; re-enable needs it back", async () => {
		const gone = {
			kind: "openai-compatible" as const,
			baseUrl: "https://api.example.org",
			auth: "ref",
		};
		const d: OperatorDeps = {
			configRef: {
				current: parseConfig({
					providers: { test: { kind: "codex" }, gone },
					model: "test/m",
					operators: [],
					allowedUsers: [],
					telegram: { enabled: false, model: "gone/glm-5.3", thinking: "xhigh" },
				}),
			},
			onConfigWritten: () => {},
		};
		// Removing the dormant pin's provider is fine while the channel is
		// off — and the dormant model/thinking ride through unclamped even
		// though glm-5.3's ladder can't express xhigh.
		expect(
			(
				await postConfig(d, {
					providers: { test: { kind: "codex" }, gone },
					model: "test/glm-5.3",
				})
			)?.status,
		).toBe(200);
		expect((await postConfig(d, { providers: { test: { kind: "codex" } } }))?.status).toBe(200);
		expect(d.configRef.current.telegram).toMatchObject({
			enabled: false,
			model: "gone/glm-5.3",
			thinking: "xhigh",
		});
		// Re-enabling without the provider is a 422 until it is restored.
		expect(
			(
				await postConfig(d, {
					telegram: { enabled: true },
					operators: [7],
				})
			)?.status,
		).toBe(422);
		expect(
			(
				await postConfig(d, {
					providers: { test: { kind: "codex" }, gone },
					telegram: { enabled: true },
					operators: [7],
				})
			)?.status,
		).toBe(200);
		expect(d.configRef.current.telegram).toMatchObject({
			enabled: true,
			model: "gone/glm-5.3",
		});
	});

	test("a delegation save replaces the whole harness block", async () => {
		const d: OperatorDeps = {
			configRef: {
				current: parseConfig({
					providers: { test: { kind: "codex" } },
					model: "test/m",
					operators: [7],
					allowedUsers: [],
					delegation: {
						harnesses: {
							pi: { kind: "pi" },
							old: { kind: "gone" },
						},
					},
				}),
			},
			onConfigWritten: () => {},
		};
		const res = await postConfig(d, {
			delegation: {
				harnesses: {
					pi: { kind: "pi", args: ["--model", "glm-5.3-air"] },
					review: { kind: "claude", args: ["--model", "glm-5.3-flash"] },
				},
			},
		});
		expect(res?.status).toBe(200);
		expect(loadConfig()?.delegation).toEqual({
			harnesses: {
				pi: { kind: "pi", args: ["--model", "glm-5.3-air"] },
				review: { kind: "claude", args: ["--model", "glm-5.3-flash"] },
			},
		});
		// The merge no longer special-cases delegation: a harness the
		// editor dropped is gone, nothing merges back from the file.
		expect(loadConfig()?.delegation?.harnesses["old"]).toBeUndefined();
	});

	test("turning delegation off then saving a block drops the parked copy", async () => {
		const d: OperatorDeps = {
			configRef: {
				current: parseConfig({
					providers: { test: { kind: "codex" } },
					model: "test/m",
					operators: [7],
					allowedUsers: [],
					delegation: {
						harnesses: { pi: { kind: "pi" } },
					},
				}),
			},
			onConfigWritten: () => {},
		};
		// Off parks the block so an on-flip can restore it.
		expect((await postConfig(d, { capabilities: { delegation: false } }))?.status).toBe(200);
		expect(loadConfig()?.delegation).toBeUndefined();
		expect(loadConfig()?.parked?.delegation).toEqual({
			harnesses: { pi: { kind: "pi" } },
		});
		// An edited block supersedes it — the stale copy must not come back.
		expect(
			(
				await postConfig(d, {
					delegation: {
						harnesses: { codex: { kind: "pi" } },
					},
				})
			)?.status,
		).toBe(200);
		expect(loadConfig()?.delegation).toEqual({
			harnesses: { codex: { kind: "pi" } },
		});
		expect(loadConfig()?.parked?.delegation).toBeUndefined();
	});

	test("re-enabling delegation without a body block restores the parked copy verbatim", async () => {
		const d: OperatorDeps = {
			configRef: {
				current: parseConfig({
					providers: { test: { kind: "codex" } },
					model: "test/m",
					operators: [7],
					allowedUsers: [],
					delegation: {
						harnesses: { pi: { kind: "pi" } },
					},
				}),
			},
			onConfigWritten: () => {},
		};
		// Off parks the whole block.
		expect((await postConfig(d, { capabilities: { delegation: false } }))?.status).toBe(200);
		expect(loadConfig()?.delegation).toBeUndefined();
		// A body-less re-enable restores the parked block as-is.
		expect((await postConfig(d, { capabilities: { delegation: true } }))?.status).toBe(200);
		expect(loadConfig()?.delegation).toEqual({
			harnesses: { pi: { kind: "pi" } },
		});
		expect(loadConfig()?.parked?.delegation).toBeUndefined();
	});

	// Retired delegation keys are stripped on DISK load only: the POST
	// merge validates through parseConfig, so a submitted block carrying
	// them is refused — never silently rewritten.
	test("a posted delegation block carrying machines is refused, not merged or stripped", async () => {
		const d: OperatorDeps = {
			configRef: {
				current: parseConfig({
					providers: { test: { kind: "codex" } },
					model: "test/m",
					operators: [7],
					allowedUsers: [],
					delegation: {
						harnesses: { pi: { kind: "pi" } },
					},
				}),
			},
			onConfigWritten: () => {},
		};
		const res = await postConfig(d, {
			delegation: {
				harnesses: { codex: { kind: "pi" } },
				machines: { evil: { machine: "evil", root: "~/evil" } },
			},
		});
		expect(res?.status).toBe(422);
		expect(((await res?.json()) as { error: string }).error).toContain(
			"delegation.machines was removed",
		);
		// A retired-shape posted block fails the same way — no silent drop.
		const legacy = await postConfig(d, {
			delegation: { harnesses: { pi: { provider: "pi", model: "m" } } },
		});
		expect(legacy?.status).toBe(422);
		// Nothing was written by either refusal — the incumbent block
		// (which lived in configRef, not on disk) is untouched.
		expect(loadConfig()).toBeNull();
		expect(d.configRef.current.delegation).toEqual({
			harnesses: { pi: { kind: "pi" } },
		});
	});

	test("a retired subagents key is refused like any unknown config key", async () => {
		const d = deps();
		const res = await postConfig(d, { subagents: { maxRuns: 2 } });
		expect(res?.status).toBe(400);
		expect(((await res?.json()) as { error: string }).error).toContain("subagents");
		expect(loadConfig()).toBeNull();
	});

	test("a retired subagents capability flip is refused", async () => {
		const d = deps();
		const res = await postConfig(d, { capabilities: { subagents: true } });
		expect(res?.status).toBe(400);
		expect(loadConfig()).toBeNull();
	});
});

describe("memory status when memory is off", () => {
	test("parked forget rows still reach the status detail", () => {
		const store = openStore(join(home, "goblin.sqlite"));
		try {
			store.memoryQueue.enqueue(new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" }).target, {
				id: "exchange/app/chat-01/1/a",
				content: "Operator: hi\nGoblin: hello",
				timestamp: new Date().toISOString(),
				conversationId: "app/chat-01",
				sourceIds: ["u1", "a1"],
			});
			store.memoryQueue.markDocumentDeleting("exchange/app/chat-01/1/a");
			const d = deps();
			d.memoryParkedForgets = () => store.memoryQueue.deletingCount();
			const status = memoryStatusResponse(d);
			expect(status.state).toBe("disabled");
			expect(status.deleting).toBe(1);
			expect(status.detail).toContain("1 outbox row awaiting forget confirmation");
			expect(status.detail).toContain("retry /forget delete <documentId>");
		} finally {
			store.close();
		}
	});
});

describe("memory/blocked route", () => {
	function postBlocked(body: unknown, d: OperatorDeps): Promise<Response | null> {
		return handleOperatorRoute(
			d,
			ACTOR,
			new Request("http://x/memory/blocked", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			"memory/blocked",
			new URL("http://x/memory/blocked"),
		);
	}

	function memoryDeps(): { d: OperatorDeps; store: ReturnType<typeof openStore>; target: string } {
		const store = openStore(join(home, "goblin.sqlite"));
		const client = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" });
		const d = deps();
		d.configRef.current = parseConfig({
			providers: { test: { kind: "codex" } },
			model: "test/m",
			operators: [7],
			allowedUsers: [],
			memory: { baseUrl: "http://127.0.0.1:1", bankId: "g" },
		});
		d.memory = {
			target: { baseUrl: "http://127.0.0.1:1", bankId: "g" },
			client,
			queue: store.memoryQueue,
			counts: () => store.memoryQueue.counts(client.target),
			deletingAll: () => store.memoryQueue.deletingCount(),
			blockedDetail: () => store.memoryQueue.blockedDetail(client.target),
			lastRecallOk: () => null,
			lastRecallAt: () => null,
		};
		return { d, store, target: client.target };
	}

	test("after a memory destination change, parked forgets say to restart, not to turn memory on", () => {
		const { d, store, target } = memoryDeps();
		try {
			store.memoryQueue.enqueue(target, {
				id: "exchange/app/chat-01/1/a",
				content: "Operator: hi\nGoblin: hello",
				timestamp: new Date().toISOString(),
				conversationId: "app/chat-01",
				sourceIds: ["u1", "a1"],
			});
			store.memoryQueue.markDocumentDeleting("exchange/app/chat-01/1/a");
			d.memoryParkedForgets = () => store.memoryQueue.deletingCount();
			d.configRef.current = { ...d.configRef.current, memory: { ...d.configRef.current.memory!, bankId: "moved" } };
			const status = memoryStatusResponse(d);
			expect(status.detail).toContain("memory destination changed — restart to apply");
			expect(status.detail).toContain("restart to apply the new memory destination, then retry /forget delete <documentId>");
			expect(status.detail).not.toContain("turn memory back on");
		} finally {
			store.close();
		}
	});

	test("retry and dismiss act on the durable blocked rows", async () => {
		const { d, store, target } = memoryDeps();
		try {
			const enqueueBlocked = (id: string) => {
				const op = store.memoryQueue.enqueue(target, {
					id,
					content: "Operator: hi\nGoblin: hello",
					timestamp: new Date().toISOString(),
					conversationId: "app/chat-01",
					sourceIds: ["u1", "a1"],
				});
				const item = store.memoryQueue.get(op);
				if (item === null) throw new Error("expected queued memory");
				store.memoryQueue.update(item, "blocked", 0, "Hindsight http failure (HTTP 429)");
			};
			enqueueBlocked("exchange/app/chat-01/1/a");

			const retried = await postBlocked({ action: "retry" }, d);
			expect(retried?.status).toBe(200);
			expect(await retried?.json()).toEqual({ ok: true, action: "retry", affected: 1 });
			expect(store.memoryQueue.counts(target).blocked).toBe(0);
			expect(store.memoryQueue.counts(target).pending).toBe(1);

			enqueueBlocked("exchange/app/chat-01/2/a");
			const dismissed = await postBlocked({ action: "dismiss" }, d);
			expect(dismissed?.status).toBe(200);
			expect(await dismissed?.json()).toEqual({ ok: true, action: "dismiss", affected: 1 });
			expect(store.memoryQueue.counts(target).blocked).toBe(0);
			expect(store.memoryQueue.counts(target).dismissed).toBe(1);
		} finally {
			store.close();
		}
	});

	test("an action with an error key covers only that cause", async () => {
		const { d, store, target } = memoryDeps();
		try {
			const block = (id: string, error: string) => {
				const op = store.memoryQueue.enqueue(target, {
					id,
					content: "Operator: hi\nGoblin: hello",
					timestamp: new Date().toISOString(),
					conversationId: "app/chat-01",
					sourceIds: ["u1", "a1"],
				});
				const item = store.memoryQueue.get(op);
				if (item === null) throw new Error("expected queued memory");
				store.memoryQueue.update(item, "blocked", 0, error);
			};
			block("exchange/app/chat-01/1/a", "HTTP 401");
			block("exchange/app/chat-01/2/a", "HTTP 500");
			const res = await postBlocked({ action: "retry", error: "HTTP 500" }, d);
			expect(await res?.json()).toEqual({ ok: true, action: "retry", affected: 1 });
			expect(store.memoryQueue.counts(target)).toMatchObject({ blocked: 1, pending: 1 });
		} finally {
			store.close();
		}
	});

	test("bad actions and unwired memory get typed refusals", async () => {
		const { d, store } = memoryDeps();
		try {
			expect((await postBlocked({ action: "maybe" }, d))?.status).toBe(422);
		} finally {
			store.close();
		}
		expect((await postBlocked({ action: "retry" }, deps()))?.status).toBe(503);
	});
});

describe("memory/status and memory/saves routes (#163)", () => {
	const NAMES: Record<string, { title: string | null }> = {
		"app/garden": { title: "Garden notes" },
		"app/blank": { title: null },
	};
	function getRoute(d: OperatorDeps, tail: string, query = ""): Promise<Response | null> {
		return handleOperatorRoute(
			d,
			ACTOR,
			new Request(`http://x/${tail}${query}`),
			tail,
			new URL(`http://x/${tail}${query}`),
		);
	}
	function wired(items: MemoryDocSummary[] = []): {
		d: OperatorDeps;
		store: ReturnType<typeof openStore>;
		target: string;
	} {
		const store = openStore(join(home, "goblin.sqlite"));
		const target = new HindsightClient({ baseUrl: "http://127.0.0.1:1", bankId: "g" }).target;
		const client = {
			target,
			listDocuments: (o: { limit: number; offset: number }) =>
				Promise.resolve({
					items: items.slice(o.offset, o.offset + o.limit),
					total: items.length,
					limit: o.limit,
					offset: o.offset,
				}),
		} as unknown as HindsightClient;
		const d = deps();
		d.configRef.current = parseConfig({
			providers: { test: { kind: "codex" } },
			model: "test/m",
			operators: [7],
			allowedUsers: [],
			memory: { baseUrl: "http://127.0.0.1:1", bankId: "g" },
		});
		d.memory = {
			target: { baseUrl: "http://127.0.0.1:1", bankId: "g" },
			client,
			queue: store.memoryQueue,
			counts: () => store.memoryQueue.counts(target),
			deletingAll: () => store.memoryQueue.deletingCount(),
			blockedDetail: () => store.memoryQueue.blockedDetail(target),
			lastRecallOk: () => null,
			lastRecallAt: () => null,
			conversationTitle: (id) => NAMES[id] ?? null,
		};
		return { d, store, target };
	}

	test("status reports the open save outage that Attention reports", async () => {
		const { d, store } = wired();
		try {
			const read = async () =>
				(await (await getRoute(d, "memory/status"))?.json()) as MemoryStatusResponse;
			expect((await read()).outageSince).toBeNull();
			d.memory!.outage = () => ({
				startedAt: 1_700_000_000_000,
				lastFailureAt: 1_700_000_000_000,
				conversationId: "app/garden",
				notified: false,
			});
			expect((await read()).outageSince).toBe(new Date(1_700_000_000_000).toISOString());
		} finally {
			store.close();
		}
	});

	test("status reports retry progress by conversation, last save, and true blocked counts", async () => {
		const { d, store, target } = wired();
		try {
			const ids: string[] = [];
			const add = (n: number, conversationId: string) => {
				const id = store.memoryQueue.enqueue(target, {
					id: `exchange/${conversationId}/${n}/a`,
					content: "Operator: hi\nGoblin: hello",
					timestamp: new Date().toISOString(),
					conversationId,
					sourceIds: ["u1", "a1"],
				});
				ids.push(id);
				const item = store.memoryQueue.get(id);
				if (item === null) throw new Error("expected queued memory");
				store.memoryQueue.update(item, "blocked", 0, "remote operation failed");
			};
			add(1, "app/garden");
			add(2, "app/garden");
			add(3, "app/blank");
			add(4, "app/gone");
			const before = (await (await getRoute(d, "memory/status"))?.json()) as MemoryStatusResponse;
			expect(before.retry).toBeNull();
			expect(before.lastSaveAt).toBeNull();
			expect(before.blockedConversations).toEqual([
				{ conversationId: "app/garden", name: "Garden notes", count: 2 },
				{ conversationId: "app/blank", name: "Untitled conversation", count: 1 },
				{ conversationId: "app/gone", name: "Deleted conversation", count: 1 },
			]);
			expect(before.blockedCauses).toEqual([{ error: "remote operation failed", count: 4 }]);

			expect(store.memoryQueue.retryBlocked(target)).toBe(4);
			// One saved, one failed again, two still queued.
			const finish = (document: string, state: "completed" | "blocked") => {
				const row = store.db
					.query<{ operation_id: string }, [string]>(
						"SELECT operation_id FROM memory_outbox WHERE document_id = ?",
					)
					.get(document);
				const item = store.memoryQueue.get(row?.operation_id ?? "");
				if (item === null) throw new Error("expected retried row");
				store.memoryQueue.update(item, state, 0, state === "blocked" ? "boom" : null);
			};
			finish("exchange/app/garden/1/a", "completed");
			finish("exchange/app/blank/3/a", "blocked");
			const after = (await (await getRoute(d, "memory/status"))?.json()) as MemoryStatusResponse;
			expect(after.retry).toMatchObject({ done: 1, queued: 2, failed: 1 });
			expect(after.retry?.conversations).toContainEqual({
				conversationId: "app/garden",
				name: "Garden notes",
				done: 1,
				queued: 1,
				failed: 0,
			});
			expect(after.retry?.conversations).toContainEqual({
				conversationId: "app/blank",
				name: "Untitled conversation",
				done: 0,
				queued: 0,
				failed: 1,
			});
			expect(typeof after.lastSaveAt).toBe("string");
			expect(after.blockedDetail).toEqual([
				{
					document: "a",
					error: "boom",
					attempts: 1,
					conversationId: "app/blank",
					conversationName: "Untitled conversation",
				},
			]);
		} finally {
			store.close();
		}
	});

	const doc = (
		id: string,
		createdAt: string,
		units: number,
		conversation?: string,
	): MemoryDocSummary => ({
		id,
		created_at: createdAt,
		updated_at: createdAt,
		text_length: 50,
		memory_unit_count: units,
		...(conversation === undefined ? {} : { document_metadata: { conversation_id: conversation } }),
	});

	test("saves lists kept exchanges newest first and rolls up the empty ones by conversation", async () => {
		const { d, store } = wired([
			doc("exchange/app/garden/1/x", "2026-11-01T10:00:00Z", 2, "app/garden"),
			doc("exchange/app/garden/5/y", "2026-11-03T10:00:00Z", 0),
			doc("exchange/app/blank/2/z", "2026-11-02T10:00:00Z", 1),
			doc("exchange/app/garden/9/w", "2026-11-04T10:00:00Z", 0, "app/garden"),
		]);
		try {
			const res = await getRoute(d, "memory/saves", "?limit=1");
			expect(res?.status).toBe(200);
			const body = (await res?.json()) as MemorySavesResponse;
			expect(body.kept.total).toBe(2);
			expect(body.kept.items).toHaveLength(1);
			expect(body.kept.items[0]).toMatchObject({
				id: "exchange/app/blank/2/z",
				factCount: 1,
				// No metadata on this one: the name comes from the document id.
				conversationId: "app/blank",
				conversationName: "Untitled conversation",
			});
			expect(body.nothingKept).toEqual({
				total: 2,
				conversations: [
					{
						conversationId: "app/garden",
						name: "Garden notes",
						count: 2,
						latestAt: "2026-11-04T10:00:00Z",
					},
				],
			});
			const page2 = (await (
				await getRoute(d, "memory/saves", "?limit=1&offset=1")
			)?.json()) as MemorySavesResponse;
			expect(page2.kept.items[0]?.id).toBe("exchange/app/garden/1/x");
			// Search matches conversation names, not only ids.
			const hit = (await (
				await getRoute(d, "memory/saves", "?q=garden%20notes")
			)?.json()) as MemorySavesResponse;
			expect(hit.kept.items.map((i) => i.id)).toEqual(["exchange/app/garden/1/x"]);
			expect((await getRoute(d, "memory/saves", "?limit=0"))?.status).toBe(422);
		} finally {
			store.close();
		}
	});

	describe("memory upstream failures (#718)", () => {
		const PERMANENT =
			"memory failed: Hindsight auth failure (HTTP 401) — retrying won't help; check memory's key, address and log";
		test.each([
			[new HindsightError("auth", 401), 502, PERMANENT],
			[new HindsightError("transport"), 503, "memory unavailable — try again later"],
			[new HindsightError("http", 500), 503, "memory unavailable — try again later"],
			[
				new HindsightError("http", 404),
				502,
				"memory failed: Hindsight http failure (HTTP 404) — retrying won't help; check memory's key, address and log",
			],
		] as const)("memory/saves answers a %s failure with %i", async (err, status, error) => {
			const { d, store } = wired();
			try {
				const client = d.memory?.client;
				if (client === undefined) throw new Error("expected wired memory");
				client.listDocuments = () => Promise.reject(err);
				const res = await getRoute(d, "memory/saves");
				expect(res?.status).toBe(status);
				expect(await res?.json()).toEqual({ error });
			} finally {
				store.close();
			}
		});
	});
});

describe("memory/forget-thread route", () => {
	const summary = (id: string): MemoryDocSummary => ({
		id,
		created_at: "2026-10-01T00:00:00Z",
		updated_at: null,
		text_length: 10,
		memory_unit_count: 1,
	});

	function forgetThreadDeps(
		items: MemoryDocSummary[],
		failDelete?: (id: string) => Error | undefined,
	): { d: OperatorDeps; store: ReturnType<typeof openStore>; deleted: string[] } {
		const store = openStore(join(home, "goblin.sqlite"));
		const deleted: string[] = [];
		const client = {
			listDocuments: (o: { limit: number; offset: number }) =>
				Promise.resolve({
					items: items.slice(o.offset, o.offset + o.limit),
					total: items.length,
					limit: o.limit,
					offset: o.offset,
				}),
			deleteDocument: (id: string) => {
				const failure = failDelete?.(id);
				if (failure !== undefined) return Promise.reject(failure);
				deleted.push(id);
				return Promise.resolve();
			},
		} as unknown as HindsightClient;
		const contexts = {
			suppress: () => {},
			deleteByDocument: () => 1,
		} as unknown as MemoryContexts;
		const queue = {
			conversationDocuments: () => [],
			documentDestinations: () => [],
			markDocumentDeleting: () => 0,
			confirmDeleted: () => 1,
		} as unknown as MemoryQueue;
		const d = deps();
		d.configRef.current = parseConfig({
			providers: { test: { kind: "codex" } },
			model: "test/m",
			operators: [7],
			allowedUsers: [],
			memory: { baseUrl: "http://127.0.0.1:1", bankId: "g" },
		});
		d.memory = {
			client,
			contexts,
			queue,
			withWorkerPaused: async <T>(fn: () => Promise<T>) => fn(),
			counts: () => ({
				pending: 0,
				submitted: 0,
				completed: 0,
				blocked: 0,
				dismissed: 0,
				deleting: 0,
			}),
			deletingAll: () => 0,
			blockedDetail: () => [],
			lastRecallOk: () => null,
			lastRecallAt: () => null,
		};
		return { d, store, deleted };
	}

	function postForgetThread(body: unknown, d: OperatorDeps): Promise<Response | null> {
		return handleOperatorRoute(
			d,
			ACTOR,
			new Request("http://x/memory/forget-thread", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: typeof body === "string" ? body : JSON.stringify(body),
			}),
			"memory/forget-thread",
			new URL("http://x/memory/forget-thread"),
		);
	}

	test("forgets every retained exchange of the thread, paging past foreign ids", async () => {
		// 150 upstream docs force the limit-100 scan to page; the two
		// matching ids sit on both pages and the collision ids never
		// match (app/12 is a different thread, app/1/child adds a
		// segment).
		const wanted = [summary("exchange/app/1/1/a"), summary("exchange/app/1/2/b")];
		const items: MemoryDocSummary[] = [wanted[0]!];
		for (let i = 0; i < 74; i++) items.push(summary(`exchange/app/12/${i}/x`));
		for (let i = 0; i < 74; i++) items.push(summary(`exchange/app/1/child/${i}/x`));
		items.push(wanted[1]!);
		const { d, store, deleted } = forgetThreadDeps(items);
		try {
			const res = await postForgetThread({ conversation: "app/1" }, d);
			expect(res?.status).toBe(200);
			expect(await res?.json()).toEqual({ ok: true, forgotten: 2, failed: [], remaining: 0 });
			expect(deleted).toEqual(["exchange/app/1/1/a", "exchange/app/1/2/b"]);
		} finally {
			store.close();
		}
	});

	test("a thread with no retained exchanges forgets nothing, successfully", async () => {
		const { d, store } = forgetThreadDeps([summary("exchange/dm:1/2/abc")]);
		try {
			const res = await postForgetThread({ conversation: "app/1" }, d);
			expect(res?.status).toBe(200);
			expect(await res?.json()).toEqual({ ok: true, forgotten: 0, failed: [], remaining: 0 });
		} finally {
			store.close();
		}
	});

	test("one failed document is reported and the rest still forget", async () => {
		const { d, store, deleted } = forgetThreadDeps(
			[summary("exchange/app/1/1/a"), summary("exchange/app/1/2/b")],
			(id) => (id === "exchange/app/1/2/b" ? new HindsightError("http", 500) : undefined),
		);
		try {
			const res = await postForgetThread({ conversation: "app/1" }, d);
			expect(res?.status).toBe(200);
			expect(await res?.json()).toEqual({
				ok: true,
				forgotten: 1,
				failed: [{ id: "exchange/app/1/2/b", error: "memory unavailable — try again later" }],
				remaining: 1,
			});
			expect(deleted).toEqual(["exchange/app/1/1/a"]);
		} finally {
			store.close();
		}
	});

	test("a permanent failure names its kind; a retryable one keeps the retry hint", async () => {
		const { d, store } = forgetThreadDeps(
			[summary("exchange/app/1/1/a"), summary("exchange/app/1/2/b")],
			(id) => (id === "exchange/app/1/1/a" ? new HindsightError("auth", 401) : new HindsightError("timeout")),
		);
		try {
			const res = await postForgetThread({ conversation: "app/1" }, d);
			expect(res?.status).toBe(200);
			const body = (await res?.json()) as MemoryForgetThreadResponse;
			expect(body.failed.map((f) => f.error)).toEqual([
				"memory failed: Hindsight auth failure (HTTP 401) — retrying won't help; check memory's key, address and log",
				"memory unavailable — try again later",
			]);
			expect(body.forgotten).toBe(0);
		} finally {
			store.close();
		}
	});

	test("a document held by an unreachable earlier bank is refused and left alone", async () => {
		const { d, store, deleted } = forgetThreadDeps([summary("exchange/app/1/1/a")]);
		d.memory!.queue = {
			conversationDocuments: () => [],
			documentDestinations: () => [{ target: "old-bank", inflight: [] }],
			markDocumentDeleting: () => 0,
			confirmDeleted: () => 1,
		} as unknown as MemoryQueue;
		try {
			const one = await handleOperatorRoute(
				d,
				ACTOR,
				new Request("http://x/m", { method: "DELETE" }),
				`memory/documents/${encodeURIComponent("exchange/app/1/1/a")}`,
				new URL("http://x/m"),
			);
			expect(one?.status).toBe(409);
			const thread = await postForgetThread({ conversation: "app/1" }, d);
			const body = (await thread?.json()) as MemoryForgetThreadResponse;
			expect(body.forgotten).toBe(0);
			expect(body.failed.map((f) => f.id)).toEqual(["exchange/app/1/1/a"]);
			expect(body.remaining).toBe(1);
			expect(deleted).toEqual([]);
		} finally {
			store.close();
		}
	});

	test("an unexpected failure on one document does not stop the others", async () => {
		const { d, store, deleted } = forgetThreadDeps(
			[summary("exchange/app/1/1/a"), summary("exchange/app/1/2/b")],
			(id) => (id === "exchange/app/1/1/a" ? new Error("disk full") : undefined),
		);
		try {
			const res = await postForgetThread({ conversation: "app/1" }, d);
			expect(res?.status).toBe(200);
			const body = (await res?.json()) as MemoryForgetThreadResponse;
			expect(body.forgotten).toBe(1);
			expect(body.failed.map((f) => f.id)).toEqual(["exchange/app/1/1/a"]);
			expect(body.failed[0]!.error).not.toContain("disk full");
			expect(deleted).toEqual(["exchange/app/1/2/b"]);
		} finally {
			store.close();
		}
	});

	describe("exchanges still in the outbox", () => {
		const TARGET = "a".repeat(64);
		const OLD_TARGET = "b".repeat(64);

		function outboxRig() {
			const { d, store } = forgetThreadDeps([]);
			const remote = new Map<string, MemoryDocSummary>();
			const sent: string[] = [];
			const hooks: { onList?: (() => void) | undefined; failDelete?: Error | undefined; failOperation?: Error | undefined } = {};
			const accepted = new Set<string>();
			const settled: string[] = [];
			let clock = Date.now();
			const client = {
				target: TARGET,
				listDocuments: (o: { limit: number; offset: number }) => {
					hooks.onList?.();
					const items = [...remote.values()];
					return Promise.resolve({ items: items.slice(o.offset, o.offset + o.limit), total: items.length, ...o });
				},
				submit: (doc: { id: string }, operationId: string) => {
					sent.push(doc.id);
					accepted.add(operationId);
					return Promise.resolve();
				},
				operation: (id: string) => {
					if (hooks.failOperation !== undefined) return Promise.reject(hooks.failOperation);
					const row = store.memoryQueue.get(id);
					if (row === null || !accepted.has(id)) return Promise.resolve(null);
					settled.push(id);
					remote.set(row.document_id, summary(row.document_id));
					return Promise.resolve({ operation_id: id, status: "completed" });
				},
				deleteDocument: (id: string) => {
					if (hooks.failDelete !== undefined) return Promise.reject(hooks.failDelete);
					remote.delete(id);
					return Promise.resolve();
				},
			} as unknown as HindsightClient;
			d.memory!.client = client;
			d.memory!.queue = store.memoryQueue;
			d.memory!.contexts = store.memoryContexts;
			const worker = new MemoryQueueWorker(store.memoryQueue, client, () => (clock += 3_600_000));
			const enqueue = (id: string, conversationId = "app/1", target = TARGET) =>
				store.memoryQueue.enqueue(target, {
					id,
					conversationId,
					sourceIds: ["u", "a"],
					timestamp: "2026-10-01T00:00:00Z",
					content: "Operator: hi\nGoblin: hello",
				});
			const forget = async () => {
				const res = await postForgetThread({ conversation: "app/1" }, d);
				expect(res?.status).toBe(200);
				return (await res?.json()) as MemoryForgetThreadResponse;
			};
			const drain = async () => {
				for (let i = 0; i < 20 && (await worker.tick()); i++);
			};
			return { store, remote, sent, settled, hooks, worker, enqueue, forget, drain };
		}

		test("a pending exchange is never sent, and other chats keep theirs", async () => {
			const r = outboxRig();
			try {
				r.enqueue("exchange/app/1/1/a");
				r.enqueue("exchange/app/12/1/b", "app/12");
				r.enqueue("exchange/app/1/child/1/c", "app/1/child");
				expect(await r.forget()).toEqual({ ok: true, forgotten: 1, failed: [], remaining: 0 });
				await r.drain();
				expect(r.sent).toEqual(["exchange/app/12/1/b", "exchange/app/1/child/1/c"]);
				expect(r.store.memoryContexts.isSuppressed("exchange/app/1/1/a")).toBe(true);
			} finally {
				r.store.close();
			}
		});

		test("a submitted exchange the service does not list yet is settled and deleted", async () => {
			const r = outboxRig();
			try {
				r.enqueue("exchange/app/1/1/a");
				await r.worker.tick();
				expect(r.sent).toEqual(["exchange/app/1/1/a"]);
				expect((await r.forget()).forgotten).toBe(1);
				await r.drain();
				expect([...r.remote.keys()]).toEqual([]);
				expect(r.store.memoryContexts.isSuppressed("exchange/app/1/1/a")).toBe(true);
			} finally {
				r.store.close();
			}
		});

		test("a refused exchange cannot come back through Retry", async () => {
			const r = outboxRig();
			try {
				r.enqueue("exchange/app/1/1/a");
				r.store.memoryQueue.update(r.store.memoryQueue.next(TARGET, Date.now())!, "blocked", 0, "refused");
				expect((await r.forget()).forgotten).toBe(1);
				expect(r.store.memoryQueue.retryBlocked(TARGET)).toBe(0);
			} finally {
				r.store.close();
			}
		});

		test("an accepted exchange whose status check was refused is settled before it is deleted", async () => {
			const r = outboxRig();
			try {
				r.enqueue("exchange/app/1/1/a");
				await r.worker.tick();
				r.hooks.failOperation = new HindsightError("http", 401);
				await r.worker.tick();
				expect(r.store.memoryQueue.counts(TARGET).blocked).toBe(1);
				expect((await r.forget()).failed.map((f) => f.id)).toEqual(["exchange/app/1/1/a"]);
				expect(r.store.memoryQueue.counts(TARGET).blocked).toBe(1);
				r.hooks.failOperation = undefined;
				expect(await r.forget()).toEqual({ ok: true, forgotten: 1, failed: [], remaining: 0 });
				expect(r.settled).toHaveLength(1);
				expect([...r.remote.keys()]).toEqual([]);
			} finally {
				r.store.close();
			}
		});

		test("an exchange made after the tap is kept, even when the service already lists it", async () => {
			const r = outboxRig();
			try {
				r.enqueue("exchange/app/1/1/a");
				r.hooks.onList = () => {
					r.hooks.onList = undefined;
					r.enqueue("exchange/app/1/3/b");
					r.enqueue("exchange/app/1/5/c");
					r.remote.set("exchange/app/1/3/b", summary("exchange/app/1/3/b"));
				};
				expect((await r.forget()).forgotten).toBe(1);
				await r.drain();
				expect(r.sent).toEqual(["exchange/app/1/3/b", "exchange/app/1/5/c"]);
				expect([...r.remote.keys()].sort()).toEqual(["exchange/app/1/3/b", "exchange/app/1/5/c"]);
			} finally {
				r.store.close();
			}
		});

		test("a queued exchange that cannot be deleted is reported until a later forget deletes it", async () => {
			const r = outboxRig();
			try {
				r.enqueue("exchange/app/1/1/a");
				r.hooks.failDelete = new HindsightError("http", 500);
				const failed = {
					ok: true as const,
					forgotten: 0,
					failed: [{ id: "exchange/app/1/1/a", error: "memory unavailable — try again later" }],
					remaining: 1,
				};
				expect(await r.forget()).toEqual(failed);
				expect(await r.forget()).toEqual(failed);
				r.hooks.failDelete = undefined;
				expect(await r.forget()).toEqual({ ok: true, forgotten: 1, failed: [], remaining: 0 });
				expect(r.store.memoryQueue.deletingCount()).toBe(0);
			} finally {
				r.store.close();
			}
		});

		test("an exchange queued for an unreachable earlier bank is reported, not dropped", async () => {
			const r = outboxRig();
			try {
				r.enqueue("exchange/app/1/1/a", "app/1", OLD_TARGET);
				const body = await r.forget();
				expect(body.failed.map((f) => f.id)).toEqual(["exchange/app/1/1/a"]);
				expect(r.store.memoryQueue.counts(OLD_TARGET).pending).toBe(1);
			} finally {
				r.store.close();
			}
		});
	});

	test("a listing that runs short of its own total fails instead of looping or half-forgetting", async () => {
		const { d, store, deleted } = forgetThreadDeps([]);
		let calls = 0;
		d.memory!.client = {
			listDocuments: () => {
				if (++calls > 5) return Promise.reject(new Error("kept asking"));
				return Promise.resolve({
					items: calls === 1 ? [summary("exchange/app/1/1/a")] : [],
					total: 3,
					limit: 100,
					offset: 0,
				});
			},
		} as unknown as HindsightClient;
		try {
			const res = await postForgetThread({ conversation: "app/1" }, d);
			expect(res?.status).toBe(502);
			expect(calls).toBe(2);
			expect(deleted).toEqual([]);
		} finally {
			store.close();
		}
	});

	test("opening one document reports how long its text is", async () => {
		const { d, store } = forgetThreadDeps([]);
		d.memory!.client = {
			getDocument: () =>
				Promise.resolve({
					id: "exchange/app/1/1/a",
					created_at: "2026-10-01T00:00:00Z",
					updated_at: null,
					original_text: "héllo",
					memory_unit_count: 0,
				}),
			listMemories: () => Promise.resolve({ items: [], total: 0 }),
		} as unknown as HindsightClient;
		try {
			const res = await handleOperatorRoute(
				d,
				ACTOR,
				new Request("http://x/m"),
				`memory/documents/${encodeURIComponent("exchange/app/1/1/a")}`,
				new URL("http://x/m"),
			);
			expect(await res?.json()).toMatchObject({ document: { textLength: 5 }, originalText: "héllo" });
		} finally {
			store.close();
		}
	});

	test("bad methods and bodies get typed refusals; unwired memory 503s", async () => {
		const get = await handleOperatorRoute(
			deps(),
			ACTOR,
			new Request("http://x/memory/forget-thread"),
			"memory/forget-thread",
			new URL("http://x/memory/forget-thread"),
		);
		expect(get?.status).toBe(405);
		const { d, store } = forgetThreadDeps([]);
		try {
			expect((await postForgetThread("not json{", d))?.status).toBe(400);
			expect((await postForgetThread({ conversation: "" }, d))?.status).toBe(422);
			expect((await postForgetThread({ conversation: "a".repeat(257) }, d))?.status).toBe(422);
		} finally {
			store.close();
		}
		expect((await postForgetThread({ conversation: "app/1" }, deps()))?.status).toBe(503);
	});
});
