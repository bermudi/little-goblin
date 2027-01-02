// Prompt names must reflect every combination of optional dependencies.
import { describe, expect, test } from "bun:test";
import { realpathSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { inputJsonSchema, isHosted } from "../../tool.ts";
import { openStore } from "../../conversation.ts";
import { appAddress } from "../../conversation-address.ts";
import { openSources } from "../../sources.ts";
import { tmpDir } from "../../testkit.ts";
import type { AuthStore } from "../../auth.ts";
import type { Config } from "../../config-schema.ts";
import type { Conversation } from "../../conversation-read.ts";
import { TOOL_NAMES } from "../tool-policy.ts";
import { withScript } from "./script.ts";
import { HindsightClient } from "../../memory/hindsight.ts";
import { MEMORY_DEFAULTS } from "../../memory/policy.ts";
import type { ProgramsStore } from "../../programs.ts";
import {
	type ArtifactToolDeps,
	type DelegateToolDeps,
	type HistorySearchDeps,
	type ImageToolDeps,
	type MailToolDeps,
	makeTools,
	type NoteToolDeps,
	type SandboxToolDeps,
	toolNames,
	type VisionToolDeps,
} from "./mod.ts";
import type { WatchToolDeps } from "./watch.ts";
import type { PostToolDeps } from "./post.ts";
import { handoverTool } from "./handover.ts";
import { shapeTool } from "./shape.ts";
import { requestSecretTool } from "./request-secret.ts";

const programs = {} as unknown as ProgramsStore;
const memoryClient = {} as unknown as HindsightClient;

describe("toolNames ↔ makeTools", () => {
	test("partial edits inherit prior trust; full replacements use the writer's trust", async () => {
		const cwd = tmpDir("goblin-tool-source-");
		const store = openStore(":memory:");
		try {
			const conversation = store.resolve(appAddress("source-edit"), cwd);
			const sources = openSources(store.db);
			const tools = makeTools({
				cwd,
				legacyFileTools: true,
				sources,
				conversationId: conversation.id,
			});
			const edit = tools.edit_file;
			const overwrite = tools.write_file;
			if (edit === undefined || isHosted(edit) || overwrite === undefined || isHosted(overwrite)) {
				throw new Error("file tools were not mounted");
			}
			const editedPath = join(cwd, "edited.txt");
			writeFileSync(editedPath, "outside source\n");
			await edit.execute!({
				path: editedPath,
				old_string: "source",
				new_string: "text",
			}, { toolCallId: "edit" });
			expect(readFileSync(editedPath, "utf8")).toBe("outside text\n");
			expect(sources.lookup("file", realpathSync(editedPath), "outside text\n")).toEqual({
				trust: "untrusted",
				origins: ["unknown"],
			});

			const completeEditPath = join(cwd, "complete-edit.txt");
			writeFileSync(completeEditPath, "all prior bytes");
			await edit.execute!({
				path: completeEditPath,
				old_string: "all prior bytes",
				new_string: "entirely new content",
			}, { toolCallId: "complete-edit" });
			expect(sources.lookup("file", realpathSync(completeEditPath), "entirely new content")).toEqual({
				trust: "trusted",
				origins: [],
			});

			const fullPath = join(cwd, "full.txt");
			writeFileSync(fullPath, "prior external bytes");
			await overwrite.execute!({ path: fullPath, content: "complete replacement" }, { toolCallId: "write" });
			expect(sources.lookup("file", realpathSync(fullPath), "complete replacement")).toEqual({
				trust: "trusted",
				origins: [],
			});
		} finally {
			store.close();
		}
	});

	test("reflection uses shared defaults and never mutates the recall-health latch", async () => {
		const outcomes: boolean[] = [];
		let reflectOk = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (new URL(request.url).pathname.endsWith("/reflect")) {
					expect(await request.json()).toMatchObject({
						budget: MEMORY_DEFAULTS.reflectBudget,
						max_tokens: MEMORY_DEFAULTS.reflectMaxTokens,
					});
					return reflectOk
						? Response.json({
								text: "A synthesis.",
								based_on: { memories: [{ id: "f", text: "A fact." }] },
							})
						: new Response("synthetic failure", { status: 503 });
				}
				return Response.json({ results: [] });
			},
		});
		try {
			const tools = makeTools({
				cwd: "/tmp",
				memory: {
					client: new HindsightClient({ baseUrl: `http://127.0.0.1:${server.port}`, bankId: "g" }),
					maxTokens: 256,
					budget: "low",
					timeoutMs: 1000,
					isExcluded: () => false,
					noteRecall: (ok) => outcomes.push(ok),
				},
			});
			const run = async (name: string) => {
				const definition = tools[name];
				if (definition === undefined || isHosted(definition)) {
					throw new Error("Expected executable tool");
				}
				return definition.execute({ query: "x" }, { toolCallId: name });
			};
			await run("memory_search");
			expect(outcomes).toEqual([true]);
			expect(await run("memory_reflect")).toMatchObject({
				error: "memory investigation unavailable",
			});
			expect(outcomes).toEqual([true]);
			reflectOk = true;
			expect(await run("memory_reflect")).toMatchObject({ synthesis: "A synthesis." });
			expect(outcomes).toEqual([true]);
		} finally {
			await server.stop(true);
		}
	});

	for (const voice of [false, true]) {
		for (const program of [false, true]) {
			for (const file of [false, true]) {
				for (const memory of [false, true]) {
					for (const transcribe of [false, true]) {
						for (const vision of [false, true]) {
							for (const image of [false, true]) {
								test(`voice=${voice}, program=${program}, file=${file}, memory=${memory}, transcribe=${transcribe}, vision=${vision}, image=${image}`, () => {
									const tools = makeTools({
										cwd: "/tmp",
										voice: voice
											? { synthesize: async () => [], deliver: async () => undefined }
											: undefined,
										program: program
											? {
													programs,
													chatId: 1,
													threadId: null,
													publicUrl: () => "https://g.ts.net",
													sendPrivate: async () => {},
													requestApproval: async () => {},
												}
											: undefined,
										file: file ? { deliver: async () => {} } : undefined,
										memory: memory
											? {
													client: memoryClient,
													maxTokens: 256,
													budget: "low",
													isExcluded: () => false,
													noteRecall: () => {},
												}
											: undefined,
										transcribe: transcribe ? { transcribe: async () => null } : undefined,
										vision: vision ? ({} as VisionToolDeps) : undefined,
										image: image ? ({} as ImageToolDeps) : undefined,
									});
									expect(toolNames(tools)).toEqual([
										"bash",
										...(voice ? ["speak"] : []),
										...(transcribe ? ["transcribe"] : []),
										...(vision ? ["vision"] : []),
										...(image ? ["generate_image"] : []),
										...(program ? ["program"] : []),
										...(file ? ["send_file"] : []),
										...(memory ? ["memory_search", "memory_reflect"] : []),
									]);
								});
							}
						}
					}
				}
			}
		}
	}
	test("every tool's wire schema is a root-level object (unions break providers)", () => {
		// Some providers cannot generate arguments against a root-level
		// oneOf — every call arrives as `{}` and fails validation.
		// Per-tool tests pin the shapes we know; this one pins the
		// invariant for every tool that will ever join the set.
		const tools = makeTools({
			cwd: "/tmp",
			voice: { synthesize: async () => [], deliver: async () => undefined },
			program: {
				programs,
				chatId: 1,
				threadId: null,
				publicUrl: () => "https://g.ts.net",
				sendPrivate: async () => {},
				requestApproval: async () => {},
			},
			file: { deliver: async () => {} },
			memory: {
				client: memoryClient,
				maxTokens: 256,
				budget: "low",
				isExcluded: () => false,
				noteRecall: () => {},
			},
			web: {
				// makeTools reads configRef.current.search even when merely
				// deciding whether to mount the search tool — the block is
				// set so search mounts too and the guards below cover it.
				configRef: { current: { search: {} } as unknown as Config },
				auth: {} as AuthStore,
			},
			transcribe: { transcribe: async () => null },
			// delegateTool's description lists the configured harnesses,
			// so the dep needs a real config block even in a shape test.
			delegate: {
				config: { harnesses: { codex: { kind: "codex" } } },
				lifecycle: {},
				pin: () => ({ address: { chatId: 0, threadId: null } }),
				workspaceDir: "/tmp",
			} as unknown as DelegateToolDeps,
			mail: {} as unknown as MailToolDeps,
			mailbox: {} as never,
			history: {} as unknown as HistorySearchDeps,
			// Mounted so the wire-schema invariant covers vision too.
			vision: {} as unknown as VisionToolDeps,
			desktop: {
				conversation: "dm:1",
				workspace: "/tmp",
				desktops: {} as never,
				browserSignins: undefined,
			},
			hand: {
				workspace: "/tmp",
				hands: {} as never,
			},
			handScreen: {
				conversation: "app/chat",
				hands: {} as never,
			},
			image: {} as unknown as ImageToolDeps,
			// The policy guard below is only as good as the fixture —
			// every remaining optional dependency is mounted so the
			// coverage is the whole tool set, not the always-on subset.
			artifact: {} as unknown as ArtifactToolDeps,
			note: {} as unknown as NoteToolDeps,
			sandbox: {} as unknown as SandboxToolDeps,
			watch: {} as unknown as WatchToolDeps,
			post: {} as unknown as PostToolDeps,
			ask: { asks: {} as never, conversationId: "c" },
			bot: {
				proposals: {} as never,
				conversationId: "c",
				configRef: {} as never,
			},
			ui: true,
		});
		const conversation = { id: "app/chat" } as Conversation;
		const context = {
			runId: "schema-test",
			inputSeqs: () => new Set<number>(),
			sourceInputSeq: () => null,
		};
		tools.handover = handoverTool({
			ownerOf: () => "little-goblin",
			rootsOf: () => [],
			list: () => [],
			send: () => ({ status: "sent" }),
		}, conversation, context);
		tools.shape = shapeTool({} as never);
		tools.request_secret = requestSecretTool({
			open: () => { throw new Error("schema test must not open a key request"); },
		}, conversation, context);
		// Policy exhaustiveness, both ways: a mounted tool without a
		// TOOL_POLICY row fails here, and so does a TOOL_NAMES entry
		// this fixture fails to mount — a mount renamed in mod.ts
		// without its row would otherwise land on CONSERVATIVE_POLICY
		// silently.
		const mounted = Object.keys(withScript(tools, { conversation: "c", maxCalls: 1 }));
		// Codex's hosted web_search replaces local search, so it mounts in
		// its own set — the same fixture with hostedSearch on.
		const hosted = Object.keys(
			makeTools({
				cwd: "/tmp",
				web: { configRef: { current: { search: {} } as unknown as Config }, auth: {} as AuthStore },
				hostedSearch: { externalWebAccess: true },
			}),
		);
		expect(hosted).toContain("web_search");
		expect(hosted).not.toContain("search");
		mounted.push("web_search");
		mounted.push(...Object.keys(makeTools({ cwd: "/tmp", legacyFileTools: true })));
		for (const name of mounted) {
			expect(TOOL_NAMES as readonly string[], `${name} needs a TOOL_POLICY row`).toContain(name);
		}
		for (const name of TOOL_NAMES) {
			expect(mounted, `${name} must be mounted by this fixture`).toContain(name);
		}
		for (const [name, t] of Object.entries(tools)) {
			const wire = inputJsonSchema(t);
			expect(wire.type, `${name} wire schema must be an object, got ${wire.type}`).toBe("object");
		}
	});

	test("desktop mounts only with its deps, ordered before ui", () => {
		const without = toolNames(makeTools({ cwd: "/tmp", ui: true }));
		expect(without).not.toContain("desktop");
		expect(without).toContain("ui");

		const withBoth = toolNames(
			makeTools({
				cwd: "/tmp",
				desktop: {
					conversation: "dm:1",
					workspace: "/tmp",
					desktops: {} as never,
					browserSignins: undefined,
				},
				ui: true,
			}),
		);
		expect(withBoth.indexOf("desktop")).toBeLessThan(withBoth.indexOf("ui"));
		expect(withBoth.at(-1)).toBe("ui");
	});
});

test("writing a skill file records the skill, and a failed record does not fail the write", async () => {
	const cwd = tmpDir("goblin-tool-skill-");
	const skills = join(cwd, "skills");
	const recorded: string[] = [];
	const tools = makeTools({
		cwd,
		legacyFileTools: true,
		skillWrites: {
			dirs: [skills],
			conversation: "c",
			record: (name) => {
				recorded.push(name);
				throw new Error("database is locked");
			},
		},
	});
	const write = tools.write_file;
	if (write === undefined || isHosted(write)) throw new Error("write_file was not mounted");
	const out = await write.execute!({ path: join(skills, "made", "SKILL.md"), content: "x" }, { toolCallId: "t" });
	expect(out).toMatchObject({ bytes: 1 });
	expect(recorded).toEqual(["made"]);
});
