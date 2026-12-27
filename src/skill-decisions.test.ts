// The shared approve/discard mechanics every door runs. The Telegram
// tap handler's stamps/answers live in tg/skill-approval.test.ts; these
// pin the disk moves' own contract plus resolveSkillProposal's
// provenance → history flow.

import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Message } from "./message.ts";
import {
	decideSkillProposal,
	discardedRoot,
	resolveSkillProposal,
	restoreCutInstalls,
	skillResolutionText,
} from "./skill-decisions.ts";
import { proposalFingerprint } from "./skill-fingerprint.ts";
import { loadCatalog } from "./agent/skills.ts";
import { listSkills } from "./stateview.ts";
import { tmpDir } from "./testkit.ts";

const draftMd = (body: string) => `---\nname: smoke-test\ndescription: smoke\n---\n${body}`;

function fixture(): {
	workspaceDir: string;
	skillsDir: string;
	proposedDir: string;
} {
	const workspaceDir = tmpDir("goblin-skilldec-");
	const skillsDir = join(workspaceDir, "skills");
	const proposedDir = join(workspaceDir, "skills-proposed");
	mkdirSync(join(proposedDir, "smoke-test"), { recursive: true });
	writeFileSync(join(proposedDir, "smoke-test", "SKILL.md"), draftMd("# smoke"));
	return { workspaceDir, skillsDir, proposedDir };
}

function row(skill = "smoke-test", conversationId = "app/abc") {
	return {
		skill,
		conversationId,
		kind: "reviewer" as const,
		reviewId: null,
		firstAt: "2026-10-17T00:00:00Z",
		lastAt: "2026-10-17T00:00:00Z",
	};
}

describe("decideSkillProposal", () => {
	test("a draft with characters the review cannot show is not installed", () => {
		const dirs = fixture();
		mkdirSync(join(dirs.proposedDir, "smoke-test", "references"));
		writeFileSync(
			join(dirs.proposedDir, "smoke-test", "references", "extra.md"),
			`Plain words.${String.fromCodePoint(0xe0041, 0xe0042)}`,
		);
		const outcome = decideSkillProposal(dirs, "smoke-test", "install");
		expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining("references/extra.md") });
		expect(existsSync(join(dirs.skillsDir, "smoke-test"))).toBe(false);
	});

	test("a draft the catalog would skip is not installed and leaves the live skill alone", () => {
		for (const [draft, problem] of [
			["# no frontmatter", "missing frontmatter"],
			["---\nname: smoke-test\n---\nbody", "description: Invalid input: expected string, received undefined"],
			["---\nname: other\ndescription: d\n---\nbody", "name must be smoke-test, not other"],
		] as const) {
			const dirs = fixture();
			const live = join(dirs.skillsDir, "smoke-test");
			mkdirSync(live, { recursive: true });
			writeFileSync(join(live, "SKILL.md"), "---\nname: smoke-test\ndescription: works\n---\nold");
			writeFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"), draft);
			expect(decideSkillProposal(dirs, "smoke-test", "install")).toEqual({
				action: "install",
				ok: false,
				reason: `Can't install smoke-test: its SKILL.md is broken (${problem}). Fix it, then try again.`,
			});
			expect(loadCatalog(dirs.skillsDir).entries.map((entry) => entry.description)).toEqual(["works"]);
			expect(readFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"), "utf8")).toBe(draft);
		}
	});

	test("a draft folder with no SKILL.md is not installed", () => {
		const dirs = fixture();
		rmSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"));
		expect(decideSkillProposal(dirs, "smoke-test", "install")).toEqual({
			action: "install",
			ok: false,
			reason: "Can't install smoke-test: it has no SKILL.md. Add one, then try again.",
		});
		expect(existsSync(join(dirs.skillsDir, "smoke-test"))).toBe(false);
	});

	test("install swaps the proposal into skills/", () => {
		const dirs = fixture();
		const d = decideSkillProposal(dirs, "smoke-test", "install");
		expect(d).toEqual({ action: "install", ok: true, replaced: false });
		expect(existsSync(join(dirs.skillsDir, "smoke-test", "SKILL.md"))).toBe(true);
		expect(existsSync(join(dirs.proposedDir, "smoke-test"))).toBe(false);
	});

	test("install over a live copy reports the replace and swaps content", () => {
		const dirs = fixture();
		mkdirSync(join(dirs.skillsDir, "smoke-test"), { recursive: true });
		writeFileSync(join(dirs.skillsDir, "smoke-test", "SKILL.md"), "# old");
		const d = decideSkillProposal(dirs, "smoke-test", "install");
		expect(d).toEqual({ action: "install", ok: true, replaced: true });
	});

	test("discard keeps the draft under its exact timestamped name", () => {
		const dirs = fixture();
		const original = readFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"));
		const now = () => new Date("2026-11-25T14:03:04.567Z");
		const d = decideSkillProposal({ ...dirs, now }, "smoke-test", "discard");
		expect(d).toEqual({ action: "discard", ok: true });
		expect(existsSync(join(dirs.proposedDir, "smoke-test"))).toBe(false);
		expect(existsSync(join(discardedRoot(dirs.workspaceDir), "smoke-test.2026-11-25T14-03-04-567Z"))).toBe(true);
		expect(
			readFileSync(
				join(discardedRoot(dirs.workspaceDir), "smoke-test.2026-11-25T14-03-04-567Z", "SKILL.md"),
			),
		).toEqual(original);
	});

	test("discard preserves nested files and relative symlinks without following them", () => {
		const dirs = fixture();
		const proposal = join(dirs.proposedDir, "smoke-test");
		mkdirSync(join(proposal, "nested"), { recursive: true });
		writeFileSync(join(proposal, "nested", "data.txt"), "nested bytes");
		writeFileSync(join(proposal, "target.txt"), "target bytes");
		symlinkSync("target.txt", join(proposal, "relative-link"));
		const d = decideSkillProposal(
			{ ...dirs, now: () => new Date("2026-11-25T14:03:04.567Z") },
			"smoke-test",
			"discard",
		);
		expect(d).toEqual({ action: "discard", ok: true });
		const kept = join(discardedRoot(dirs.workspaceDir), "smoke-test.2026-11-25T14-03-04-567Z");
		expect(readFileSync(join(kept, "nested", "data.txt"), "utf8")).toBe("nested bytes");
		expect(lstatSync(join(kept, "relative-link")).isSymbolicLink()).toBe(true);
		expect(readlinkSync(join(kept, "relative-link"))).toBe("target.txt");
		expect(readFileSync(join(kept, "target.txt"), "utf8")).toBe("target bytes");
	});

	test("discards at different times keep both drafts with their own bytes", () => {
		const dirs = fixture();
		const now = () => new Date("2026-11-25T14:03:04.567Z");
		expect(decideSkillProposal({ ...dirs, now }, "smoke-test", "discard")).toEqual({
			action: "discard",
			ok: true,
		});
		mkdirSync(join(dirs.proposedDir, "smoke-test"));
		writeFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"), draftMd("# later"));
		const later = () => new Date("2026-11-25T14:03:05.567Z");
		expect(decideSkillProposal({ ...dirs, now: later }, "smoke-test", "discard")).toEqual({
			action: "discard",
			ok: true,
		});
		expect(
			readFileSync(
				join(discardedRoot(dirs.workspaceDir), "smoke-test.2026-11-25T14-03-04-567Z", "SKILL.md"),
				"utf8",
			),
		).toBe(draftMd("# smoke"));
		expect(
			readFileSync(
				join(discardedRoot(dirs.workspaceDir), "smoke-test.2026-11-25T14-03-05-567Z", "SKILL.md"),
				"utf8",
			),
		).toBe(draftMd("# later"));
	});

	test("a same-time discard conflict keeps both the first copy and second proposal unchanged", () => {
		const dirs = fixture();
		const first = readFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"));
		const now = () => new Date("2026-11-25T14:03:04.567Z");
		expect(decideSkillProposal({ ...dirs, now }, "smoke-test", "discard")).toEqual({
			action: "discard",
			ok: true,
		});
		mkdirSync(join(dirs.proposedDir, "smoke-test"));
		writeFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"), "# second");
		const second = readFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"));
		expect(decideSkillProposal({ ...dirs, now }, "smoke-test", "discard")).toEqual({
			action: "discard",
			ok: false,
			reason: "discard target exists",
		});
		expect(
			readFileSync(
				join(discardedRoot(dirs.workspaceDir), "smoke-test.2026-11-25T14-03-04-567Z", "SKILL.md"),
			),
		).toEqual(first);
		expect(readFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"))).toEqual(second);
	});

	test("unsafe discarded roots refuse without changing the proposal or writing through a symlink", () => {
		for (const kind of ["symlink", "file"] as const) {
			const dirs = fixture();
			const original = readFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"));
			if (kind === "symlink") {
				const outside = join(dirs.workspaceDir, "outside");
				mkdirSync(outside);
				symlinkSync(outside, discardedRoot(dirs.workspaceDir), "dir");
			} else {
				writeFileSync(discardedRoot(dirs.workspaceDir), "sentinel");
			}
			const outcome = decideSkillProposal(
				{ ...dirs, now: () => new Date("2026-11-25T14:03:04.567Z") },
				"smoke-test",
				"discard",
			);
			expect(outcome).toEqual({
				action: "discard",
				ok: false,
				reason: kind === "symlink" ? "skills-discarded is a symlink" : "skills-discarded is not a directory",
			});
			expect(readFileSync(join(dirs.proposedDir, "smoke-test", "SKILL.md"))).toEqual(original);
			if (kind === "symlink") {
				expect(readdirSync(join(dirs.workspaceDir, "outside"))).toEqual([]);
			} else {
				expect(readFileSync(discardedRoot(dirs.workspaceDir), "utf8")).toBe("sentinel");
			}
		}
	});

	test("discarded drafts are absent from the installed and proposed listings and catalogs", () => {
		const dirs = fixture();
		expect(
			decideSkillProposal(
				{ ...dirs, now: () => new Date("2026-11-25T14:03:04.567Z") },
				"smoke-test",
				"discard",
			),
		).toEqual({ action: "discard", ok: true });
		expect(listSkills(dirs.skillsDir, dirs.proposedDir)).toMatchObject({
			skills: [],
			proposed: [],
			catalog: [],
		});
		expect(loadCatalog(dirs.skillsDir).entries).toEqual([]);
		expect(loadCatalog(dirs.proposedDir).entries).toEqual([]);
	});

	test("a gone proposal answers gone — no throw, no mutation", () => {
		const dirs = fixture();
		const d = decideSkillProposal(dirs, "vanished", "install");
		expect(d).toEqual({ action: "install", ok: false, reason: "gone" });
	});

	test("a symlinked proposal is refused — operator state, not a skill", () => {
		const dirs = fixture();
		mkdirSync(join(dirs.workspaceDir, "real"), { recursive: true });
		symlinkSync(join(dirs.workspaceDir, "real"), join(dirs.proposedDir, "linked"), "dir");
		const d = decideSkillProposal(dirs, "linked", "discard");
		expect(d).toEqual({ action: "discard", ok: false, reason: "proposal dir is a symlink" });
		expect(existsSync(join(dirs.proposedDir, "linked"))).toBe(true);
	});

	for (const action of ["discard", "install"] as const) {
		test(`${action} on a proposal folder Goblin may not move names the folder, then works once fixed`, () => {
			const dirs = fixture();
			const proposed = join(dirs.proposedDir, "smoke-test");
			try {
				chmodSync(proposed, 0o000);
				const refused = decideSkillProposal(dirs, "smoke-test", action);
				expect(refused).toEqual({
					action,
					ok: false,
					reason: `Can't ${action} smoke-test: permission denied on smoke-test. Fix its permissions, then try again.`,
				});
				expect(readdirSync(dirs.proposedDir)).toEqual(["smoke-test"]);
				chmodSync(proposed, 0o755);
				expect(decideSkillProposal(dirs, "smoke-test", action)).toEqual(
					action === "install" ? { action, ok: true, replaced: false } : { action, ok: true },
				);
				expect(existsSync(proposed)).toBe(false);
			} finally {
				if (existsSync(proposed)) chmodSync(proposed, 0o755);
			}
		});
	}

	for (const [action, folder, label] of [
		["install", "skills", "a read-only skills folder"],
		["discard", "skills-discarded", "a read-only skills-discarded folder"],
	] as const) {
		test(`${action} into ${label} names that folder, not the proposal`, () => {
			const dirs = fixture();
			const locked = join(dirs.workspaceDir, folder);
			mkdirSync(locked, { recursive: true });
			try {
				chmodSync(locked, 0o555);
				expect(decideSkillProposal(dirs, "smoke-test", action)).toEqual({
					action,
					ok: false,
					reason: `Can't ${action} smoke-test: permission denied on ${folder}. Fix its permissions, then try again.`,
				});
				expect(readdirSync(dirs.proposedDir)).toEqual(["smoke-test"]);
			} finally {
				chmodSync(locked, 0o755);
			}
		});
	}

	for (const mode of [0o000, 0o444]) {
		for (const [action, folder, live] of [
			["install", "skills", false],
			["install", "skills", true],
			["install", "skills-proposed", false],
			["discard", "skills-proposed", false],
			["discard", "skills-discarded", false],
			["install", ".reviewer-staging", true],
		] as const) {
			test(`${action}${live ? " over a live copy" : ""} with ${folder} at mode ${mode.toString(8)} names ${folder}`, () => {
				const dirs = fixture();
				if (live) {
					mkdirSync(join(dirs.skillsDir, "smoke-test"), { recursive: true });
					writeFileSync(join(dirs.skillsDir, "smoke-test", "SKILL.md"), "# live");
				}
				const locked = join(dirs.workspaceDir, folder);
				mkdirSync(locked, { recursive: true });
				try {
					chmodSync(locked, mode);
					expect(decideSkillProposal(dirs, "smoke-test", action)).toEqual({
						action,
						ok: false,
						reason: `Can't ${action} smoke-test: permission denied on ${folder}. Fix its permissions, then try again.`,
					});
				} finally {
					chmodSync(locked, 0o755);
				}
				expect(readdirSync(dirs.proposedDir)).toEqual(["smoke-test"]);
				if (live) expect(readFileSync(join(dirs.skillsDir, "smoke-test", "SKILL.md"), "utf8")).toBe("# live");
			});
		}
	}

	for (const action of ["install", "discard"] as const) {
		test(`${action} that must create its folder in a read-only workspace names the workspace`, () => {
			const dirs = fixture();
			try {
				chmodSync(dirs.workspaceDir, 0o555);
				expect(decideSkillProposal(dirs, "smoke-test", action)).toEqual({
					action,
					ok: false,
					reason: `Can't ${action} smoke-test: permission denied on ${dirs.workspaceDir}. Fix its permissions, then try again.`,
				});
			} finally {
				chmodSync(dirs.workspaceDir, 0o755);
			}
			expect(readdirSync(dirs.proposedDir)).toEqual(["smoke-test"]);
		});
	}

	for (const mode of [0o000, 0o444]) {
		for (const action of ["install", "discard"] as const) {
			test(`${action} with the workspace at mode ${mode.toString(8)} names the workspace`, () => {
				const dirs = fixture();
				try {
					chmodSync(dirs.workspaceDir, mode);
					expect(decideSkillProposal(dirs, "smoke-test", action)).toEqual({
						action,
						ok: false,
						reason: `Can't ${action} smoke-test: permission denied on ${dirs.workspaceDir}. Fix its permissions, then try again.`,
					});
				} finally {
					chmodSync(dirs.workspaceDir, 0o755);
				}
				expect(readdirSync(dirs.proposedDir)).toEqual(["smoke-test"]);
			});
		}
	}

	test("install of a proposal with an unreadable subfolder is refused and moves nothing", () => {
		const dirs = fixture();
		const notes = join(dirs.proposedDir, "smoke-test", "notes");
		mkdirSync(notes);
		writeFileSync(join(notes, "a.md"), "a");
		try {
			chmodSync(notes, 0o000);
			expect(decideSkillProposal(dirs, "smoke-test", "install")).toEqual({
				action: "install",
				ok: false,
				reason: "Can't install smoke-test: permission denied on smoke-test/notes. Fix its permissions, then try again.",
			});
			expect(existsSync(join(dirs.skillsDir, "smoke-test"))).toBe(false);
			expect(readdirSync(dirs.proposedDir)).toEqual(["smoke-test"]);
		} finally {
			chmodSync(notes, 0o755);
		}
	});
});

describe("resolveSkillProposal", () => {
	function recordedStore() {
		const appended: { conversation: string; text: string }[] = [];
		return {
			appended,
			append(id: string, messages: Message[]) {
				appended.push({
					conversation: id,
					text: (messages[0]!.parts[0] as { text: string }).text,
				});
			},
		};
	}

	test("an install appends the resolution to the learning conversation", () => {
		const dirs = fixture();
		const store = recordedStore();
		const d = resolveSkillProposal(
			{
				...dirs,
				forSkill: () => [row()],
				store,
			},
			"smoke-test",
			"install",
		);
		expect(d.ok).toBe(true);
		expect(store.appended).toEqual([
			{ conversation: "app/abc", text: "skill proposal resolved: smoke-test — installed" },
		]);
	});

	test("the learning conversation is announced after its note, and only when one was stored", () => {
		const dirs = fixture();
		const store = recordedStore();
		const announced: string[] = [];
		const changed = (id: string) => void announced.push(`${id}:${store.appended.length}`);
		resolveSkillProposal({ ...dirs, forSkill: () => [row()], store, changed }, "vanished", "install");
		expect(announced).toEqual([]);
		resolveSkillProposal({ ...dirs, forSkill: () => [row()], store, changed }, "smoke-test", "discard");
		expect(announced).toEqual(["app/abc:1"]);
	});

	test("a discard records the resolution in history", () => {
		const dirs = fixture();
		const store = recordedStore();
		resolveSkillProposal({ ...dirs, forSkill: () => [row()], store }, "smoke-test", "discard");
		expect(store.appended[0]!.text).toBe(
			"skill proposal resolved: smoke-test — discarded",
		);
	});

	test("no provenance row — the decision still lands, nothing appended", () => {
		const dirs = fixture();
		const store = recordedStore();
		const d = resolveSkillProposal({ ...dirs, forSkill: () => [], store }, "smoke-test", "discard");
		expect(d.ok).toBe(true);
		expect(existsSync(join(dirs.proposedDir, "smoke-test"))).toBe(false);
		expect(store.appended).toEqual([]);
	});

	test("a failed decision never writes history", () => {
		const dirs = fixture();
		const store = recordedStore();
		const d = resolveSkillProposal(
			{ ...dirs, forSkill: () => [row()], store },
			"vanished",
			"install",
		);
		expect(d).toEqual({ action: "install", ok: false, reason: "gone" });
		expect(store.appended).toEqual([]);
	});

	test("no store seam — decides and logs, history skipped", () => {
		const dirs = fixture();
		const d = resolveSkillProposal({ ...dirs, forSkill: () => [row()] }, "smoke-test", "discard");
		expect(d.ok).toBe(true);
	});
});

describe("skillResolutionText", () => {
	test("install wording carries the replace note only when it happened", () => {
		expect(skillResolutionText({ action: "install", ok: true, replaced: false }, "x")).toBe(
			"skill proposal resolved: x — installed",
		);
		expect(skillResolutionText({ action: "install", ok: true, replaced: true }, "x")).toBe(
			"skill proposal resolved: x — installed (replaced live copy)",
		);
		expect(skillResolutionText({ action: "discard", ok: true }, "x")).toBe(
			"skill proposal resolved: x — discarded",
		);
	});
});

describe("proposalFingerprint", () => {
	test("retargeting a symlink changes the fingerprint", () => {
		const dir = tmpDir("fp-link-");
		mkdirSync(join(dir, "s"));
		const link = join(dir, "s", "SKILL.md");
		symlinkSync("/etc/hostname", link);
		const before = proposalFingerprint(dir, "s");
		rmSync(link);
		symlinkSync("/etc/hosts", link);
		expect(proposalFingerprint(dir, "s")).not.toBe(before);
	});
});

describe("decideSkillProposal leaves operator state and working skills alone", () => {
	const skillMd = (dirs: ReturnType<typeof fixture>, root: "proposedDir" | "skillsDir") =>
		join(dirs[root], "smoke-test", "SKILL.md");

	test("a linked draft or a linked live skill is never installed over", () => {
		const linkedDraft = fixture();
		const elsewhere = tmpDir("goblin-skilldec-elsewhere-");
		writeFileSync(join(elsewhere, "SKILL.md"), draftMd("# elsewhere"));
		rmSync(join(linkedDraft.proposedDir, "smoke-test"), { recursive: true });
		symlinkSync(elsewhere, join(linkedDraft.proposedDir, "smoke-test"));
		expect(decideSkillProposal(linkedDraft, "smoke-test", "install")).toMatchObject({
			reason: "proposal dir is a symlink",
		});

		const linkedLive = fixture();
		mkdirSync(linkedLive.skillsDir);
		symlinkSync(elsewhere, join(linkedLive.skillsDir, "smoke-test"));
		expect(decideSkillProposal(linkedLive, "smoke-test", "install")).toMatchObject({
			reason: "live skill is a symlink",
		});
		expect(readlinkSync(join(linkedLive.skillsDir, "smoke-test"))).toBe(elsewhere);
	});

	test("if the new copy cannot move in, the live skill is put back", () => {
		const dirs = fixture();
		mkdirSync(join(dirs.skillsDir, "smoke-test"), { recursive: true });
		writeFileSync(skillMd(dirs, "skillsDir"), draftMd("# live"));
		const now = (): Date => {
			rmSync(join(dirs.proposedDir, "smoke-test"), { recursive: true });
			return new Date();
		};
		expect(() => decideSkillProposal({ ...dirs, now }, "smoke-test", "install")).toThrow("ENOENT");
		expect(readFileSync(skillMd(dirs, "skillsDir"), "utf8")).toBe(draftMd("# live"));
	});

	describe("an install cut between its two moves", () => {
		function cut(): ReturnType<typeof fixture> & { parked: string } {
			const dirs = fixture();
			const parked = join(dirs.workspaceDir, ".reviewer-staging", ".replaced-approve-1790000000000-smoke-test");
			mkdirSync(parked, { recursive: true });
			mkdirSync(dirs.skillsDir, { recursive: true });
			writeFileSync(join(parked, "SKILL.md"), draftMd("# live"));
			return { ...dirs, parked };
		}

		test("gets its live skill back at boot, and the proposal can still be installed", () => {
			const dirs = cut();

			restoreCutInstalls(dirs);

			expect(readFileSync(skillMd(dirs, "skillsDir"), "utf8")).toBe(draftMd("# live"));
			expect(readFileSync(skillMd(dirs, "proposedDir"), "utf8")).toBe(draftMd("# smoke"));
			expect(existsSync(dirs.parked)).toBe(false);
			expect(decideSkillProposal(dirs, "smoke-test", "install")).toMatchObject({ ok: true, replaced: true });
			expect(readFileSync(skillMd(dirs, "skillsDir"), "utf8")).toBe(draftMd("# smoke"));
		});

		test("an old copy never replaces a live skill", () => {
			const dirs = cut();
			mkdirSync(join(dirs.skillsDir, "smoke-test"));
			writeFileSync(skillMd(dirs, "skillsDir"), draftMd("# newer"));

			restoreCutInstalls(dirs);

			expect(readFileSync(skillMd(dirs, "skillsDir"), "utf8")).toBe(draftMd("# newer"));
			expect(existsSync(dirs.parked)).toBe(true);
		});

		test("a copy left by a finished install does not bring a removed skill back", () => {
			const dirs = cut();
			rmSync(join(dirs.proposedDir, "smoke-test"), { recursive: true });

			restoreCutInstalls(dirs);

			expect(existsSync(join(dirs.skillsDir, "smoke-test"))).toBe(false);
		});
	});

	test("a fault that is not about permissions is not dressed up as one", () => {
		const dirs = fixture();
		writeFileSync(dirs.skillsDir, "a file where the catalog should be");
		expect(() => decideSkillProposal(dirs, "smoke-test", "install")).toThrow();
	});

	test("hidden characters written as YAML escapes, or beside a zero byte, stop the install", () => {
		const hidden = String.fromCodePoint(0xe0041, 0xe0042);
		for (const text of [
			'---\nname: smoke-test\ndescription: "smoke \\U000E0041\\U000E0042"\n---\n# smoke',
			'---\nname: smoke-test\ndescription: smoke\ncompatibility: "bash \\U000E0041"\n---\n# smoke',
			draftMd(`# smoke\u0000 ${hidden}`),
		]) {
			const dirs = fixture();
			writeFileSync(skillMd(dirs, "proposedDir"), text);
			expect(decideSkillProposal(dirs, "smoke-test", "install")).toMatchObject({
				ok: false,
				reason: expect.stringContaining("hidden characters"),
			});
		}
	});

	test("hidden characters in a file name are caught; a byte-order mark and binaries pass", () => {
		const named = fixture();
		writeFileSync(join(named.proposedDir, "smoke-test", "a\u202Eb.md"), "plain");
		expect(decideSkillProposal(named, "smoke-test", "install")).toMatchObject({ ok: false });

		const benign = fixture();
		writeFileSync(join(benign.proposedDir, "smoke-test", "notes.md"), "\uFEFFplain words");
		writeFileSync(
			join(benign.proposedDir, "smoke-test", "logo.bin"),
			Buffer.concat([Buffer.from([0, 1]), Buffer.from("\u202E")]),
		);
		expect(decideSkillProposal(benign, "smoke-test", "install")).toMatchObject({ ok: true });
	});

	test("the hidden character check does not follow a link out of the draft or in a loop", () => {
		const outward = fixture();
		const notes = join(outward.workspaceDir, "notes");
		mkdirSync(notes);
		writeFileSync(join(notes, "page.md"), "text\u202Ewith a direction override");
		symlinkSync(notes, join(outward.proposedDir, "smoke-test", "references"), "dir");
		expect(decideSkillProposal(outward, "smoke-test", "install")).toMatchObject({ ok: true });

		const looped = fixture();
		symlinkSync(".", join(looped.proposedDir, "smoke-test", "self"));
		expect(decideSkillProposal(looped, "smoke-test", "install")).toMatchObject({ ok: true });

		const nested = fixture();
		mkdirSync(join(nested.proposedDir, "smoke-test", "deep"));
		writeFileSync(join(nested.proposedDir, "smoke-test", "deep", "page.md"), "text\u202Ehere");
		expect(decideSkillProposal(nested, "smoke-test", "install")).toMatchObject({
			ok: false,
			reason: expect.stringContaining("deep/page.md"),
		});
	});

	test("a decision stands when the chat cannot be told about it", () => {
		const dirs = fixture();
		const store = {
			append: (): void => {
				throw new Error("disk full");
			},
		};
		const decision = resolveSkillProposal(
			{ ...dirs, forSkill: () => [row()], store },
			"smoke-test",
			"install",
		);
		expect(decision).toMatchObject({ ok: true });
		expect(existsSync(skillMd(dirs, "skillsDir"))).toBe(true);
	});
});
