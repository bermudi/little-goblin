// Skill catalog — scan <root>/*/SKILL.md, validate frontmatter per the
// Agent Skills spec, render the "## skills" prompt section. Scanned at
// snapshot build, not per turn. A malformed entry warns and skips; it
// never kills a turn.

import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { log } from "../log.ts";
import { readFileAt } from "../prompt-file.ts";
import type { PromptFileSnapshot } from "../prompt-file.ts";
import { isErrno } from "../errno.ts";
import { errorMessage } from "../narrow.ts";

// Frontmatter lives at the top of the file; a --- that doesn't close
// inside the head is malformed, not large.
const HEAD_BYTES = 16 * 1024;
// A self-authored catalog bigger than this is already a bug — cap and
// warn rather than stuff the prompt.
const MAX_ENTRIES = 128;

// Spec name rule: 1–64 chars, a-z0-9 and hyphens, no leading/trailing
// hyphen, no consecutive hyphens.
export const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NAME_MAX = 64;

const oneLine = (max: number) =>
	z
		.string()
		.transform((value) => value.replace(/\s+/g, " ").trim())
		.pipe(z.string().min(1).max(max));

const frontmatterSchema = z.object({
	name: z.string().min(1).max(NAME_MAX),
	description: oneLine(1024),
	license: z.string().optional(),
	compatibility: oneLine(500).optional(),
	// Spec-legal values run deeper than strings — openclaw skills carry a
	// nested object under `metadata`, hermes skills lists. Nothing reads
	// them here, so values stay unknown and pass through.
	metadata: z.record(z.string(), z.unknown()).optional(),
	// Spec-experimental; nothing here enforces per-skill tool scope, but
	// the spec form is a LIST ("allowed-tools:\n  - Bash(...)") — a bare
	// string schema rejected the spec's own shape and silently dropped
	// real skills from the catalog. Accept both; ignore for behavior.
	"allowed-tools": z.union([z.string(), z.array(z.string())]).optional(),
	// Non-spec extension the operator's catalog carries: manual-only
	// skills stay out of the advertised list.
	"disable-model-invocation": z.boolean().optional(),
});
// z.object strips unknown keys — real skills carry extra fields and
// that's tolerated, not an error.

type Frontmatter = z.infer<typeof frontmatterSchema>;

export interface SkillEntry {
	name: string;
	description: string;
	compatibility?: string;
	/** Path shown in the prompt — relative to the workspace. */
	path: string;
	/**
	 * disable-model-invocation: valid but unadvertised in the prompt
	 * section. Explicit invocation (ruling 2026-10-21) may still name it.
	 */
	manualOnly?: boolean;
	sourceBytes?: string;
	sourceRealPath?: string;
}

export interface SkippedSkill {
	/**
	 * Directory basename — the only reliable name when the frontmatter
	 * itself is broken.
	 */
	dir: string;
	/** One line — zod issue path+message or a structural reason; never file content. */
	reason: string;
	sourceBytes?: string;
	sourceRealPath?: string;
}

export interface SkillCatalog {
	entries: SkillEntry[];
	/** Entries skipped as malformed — each already log.warn'ed. */
	skipped: SkippedSkill[];
	/** Basename of the scanned root — the leaf dir that entries and the section prose share. */
	root: string;
	/** Total valid entries scanned when the catalog hit MAX_ENTRIES —
	 *  the prompt section names the truncation like the malformed count. */
	capped?: number;
}

// Bounded read of the file head — enough for frontmatter, never the body.
export function readHead(path: string): string {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(HEAD_BYTES);
		const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
		return buf.subarray(0, n).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

// Split and validate frontmatter. Returns the parsed frontmatter or a
// human-readable reason it's malformed.
export function parseSkill(head: string): { fm: Frontmatter } | { err: string } {
	const firstBreak = head.indexOf("\n");
	const firstLine = firstBreak === -1 ? head : head.slice(0, firstBreak);
	if (firstLine.trim() !== "---") return { err: "missing frontmatter" };
	const rest = head.slice(firstBreak + 1);
	const close = rest.search(/^---[ \t]*$/m);
	if (close === -1) return { err: "unterminated frontmatter" };

	let raw: unknown;
	try {
		raw = Bun.YAML.parse(rest.slice(0, close));
	} catch (err) {
		return { err: `invalid YAML frontmatter: ${errorMessage(err)}` };
	}
	const parsed = frontmatterSchema.safeParse(raw);
	if (!parsed.success) {
		// One line per skill — the log field and the prompt section both
		// carry this string, so issues flatten to "path: message".
		return {
			err: parsed.error.issues
				.map((i) => (i.path.length === 0 ? i.message : `${i.path.join(".")}: ${i.message}`))
				.join("; "),
		};
	}
	const fm = parsed.data;
	if (!NAME_RE.test(fm.name)) {
		return { err: `invalid skill name ${JSON.stringify(fm.name)}` };
	}
	return { fm };
}

export function skillProblem(head: string, skill: string): string | null {
	const parsed = parseSkill(head);
	if ("err" in parsed) return parsed.err;
	return parsed.fm.name === skill ? null : `name must be ${skill}, not ${parsed.fm.name}`;
}

export type CatalogWarn = (msg: string, fields: Record<string, unknown>) => void;

export function loadCatalog(
	root: string,
	warn: CatalogWarn = (msg, fields) => log.warn(msg, fields),
	options: { snapshotPromptInputs?: boolean; readPromptFile?: (path: string) => PromptFileSnapshot } = {},
): SkillCatalog {
	const leaf = basename(root);
	let dirents;
	try {
		dirents = readdirSync(root, { withFileTypes: true });
	} catch (err) {
		// No catalog dir is an empty catalog, not an error.
		if (isErrno(err) && err.code === "ENOENT")
			return { entries: [], skipped: [], root: leaf };
		throw err;
	}

	const entries: SkillEntry[] = [];
	const skipped: SkippedSkill[] = [];
	const skip = (name: string, path: string, reason: string, source?: PromptFileSnapshot) => {
		skipped.push({
			dir: name,
			reason,
			...(source === undefined ? {} : { sourceBytes: source.text, sourceRealPath: source.realPath }),
		});
		warn("skill skipped", { path, reason });
	};

	for (const dirent of dirents) {
		const dir = join(root, dirent.name);
		let stats;
		try {
			// statSync follows symlinks — a linked-in skill resolves to its
			// target; a broken link throws and is skipped below.
			stats = statSync(dir);
		} catch (err) {
			skip(dirent.name, dir, `cannot stat: ${errorMessage(err)}`);
			continue;
		}
		// Loose files in the root are not skills — ignored silently.
		if (!stats.isDirectory()) continue;

		const file = join(dir, "SKILL.md");
		let head: string;
		let source: PromptFileSnapshot | undefined;
		try {
			if (options.snapshotPromptInputs) {
				source = (options.readPromptFile ?? readFileAt)(file);
				head = Buffer.from(source.text).subarray(0, HEAD_BYTES).toString("utf8");
			} else {
				head = readHead(file);
			}
		} catch (err) {
			// A malformed or unreadable entry warns and skips — only the
			// catalog root read (above) may kill the load.
			skip(
				dirent.name,
				dir,
				isErrno(err) && err.code === "ENOENT"
					? "no SKILL.md"
					: `cannot read SKILL.md: ${errorMessage(err)}`,
				source,
			);
			continue;
		}
		const parsed = parseSkill(head);
		if ("err" in parsed) {
			skip(dirent.name, file, parsed.err, source);
			continue;
		}
		const fm = parsed.fm;
		if (fm.name === "browser") continue;
		// Spec: name must match the parent directory name — for a linked
		// skill that's the link's name, which is what the catalog shows.
		if (fm.name !== dirent.name) {
			skip(
				dirent.name,
				file,
				`name "${fm.name}" does not match directory "${dirent.name}"`,
				source,
			);
			continue;
		}
		// Manual-only stays in the catalog (the picker and explicit
		// invocation list it) — only the prompt section filters it out.
		const manualOnly = fm["disable-model-invocation"] === true;

		entries.push({
			name: fm.name,
			description: fm.description,
			...(fm.compatibility !== undefined ? { compatibility: fm.compatibility } : {}),
			path: join(leaf, dirent.name, "SKILL.md"),
			...(manualOnly ? { manualOnly: true } : {}),
			...(source === undefined ? {} : { sourceBytes: source.text, sourceRealPath: source.realPath }),
		});
	}

	entries.sort((a, b) => a.name.localeCompare(b.name));
	let capped: number | undefined;
	if (entries.length > MAX_ENTRIES) {
		warn("skill catalog capped", {
			root,
			total: entries.length,
			kept: MAX_ENTRIES,
		});
		capped = entries.length;
		entries.length = MAX_ENTRIES;
	}
	return { entries, skipped, root: leaf, ...(capped !== undefined ? { capped } : {}) };
}

// The prompt section renders even when empty — it's also the notice
// that the capability exists. Proposals (reviewer or self-authored
// drafts, never installed without the operator's yes) are listed so any
// conversation can act on an approve request. linkBase resolves
// workspace-relative paths to absolute — project conversations cwd
// outside the workspace, where `skills/…` would resolve inside the
// project.
export function formatSkillsSection(
	catalog: SkillCatalog,
	proposals?: SkillCatalog,
	linkBase?: string,
): string[] {
	const skillsRoot = linkBase === undefined ? catalog.root : join(linkBase, catalog.root);
	const proposalsLeaf = proposals?.root ?? "skills-proposed";
	const proposedRoot = linkBase === undefined ? proposalsLeaf : join(linkBase, proposalsLeaf);
	const discardedRoot = linkBase === undefined ? "skills-discarded" : join(linkBase, "skills-discarded");
	const validatePath =
		linkBase === undefined
			? `./${catalog.root}/<name>`
			: `'${join(skillsRoot, "<name>").replace(/'/g, "'\\''")}'`;
	const lines = [
		"## skills",
		"",
		`Skills are directories under \`${skillsRoot}/\` — each a SKILL.md (frontmatter:`,
		"name, description) with instructions plus any scripts/files it needs.",
		"When a request matches one, read its SKILL.md with bash (cat) and follow it, even",
		"for work you already know how to do — the skill is how it is done",
		"here. Save what you learn: after a hard or iterative task, when the",
		"operator corrects you, or when a loaded skill proves wrong or",
		"missing steps, distill the lesson. Fold into an existing skill",
		`first — edit ${skillsRoot}/<name>/SKILL.md directly (installed means`,
		"the operator approved it) and fix a broken skill before finishing.",
		`A genuinely new skill drafts under ${proposedRoot}/<name>/SKILL.md —`,
		`never straight into ${skillsRoot}/ — then tell the operator a`,
		"proposal waits. Every skill write gets",
		`\`skills-ref validate ${validatePath}\` via bash (a draft the same`,
		"way) and a one-line description. Edits load when the next",
		"conversation starts.",
		"",
	];
	// Manual-only is a picker/explicit-invocation fact, never an
	// advertised one — the model must not learn the name here.
	const advertised = catalog.entries.filter((e) => e.manualOnly !== true);
	if (advertised.length === 0) {
		lines.push("(none yet)");
	} else {
		for (const e of advertised) {
			const req = e.compatibility ? ` [${e.compatibility}]` : "";
			const path = linkBase === undefined ? e.path : join(linkBase, e.path);
			lines.push(`- ${e.name} — ${e.description}${req} (${path})`);
		}
	}
	if (catalog.capped !== undefined) {
		lines.push(
			`(catalog capped at ${catalog.entries.length} of ${catalog.capped} entries — see goblin.log)`,
		);
	}
	if (catalog.skipped.length > 0) {
		lines.push(
			`(${catalog.skipped.length} ${catalog.skipped.length === 1 ? "entry" : "entries"} skipped as malformed — see goblin.log)`,
		);
		for (const s of catalog.skipped) {
			lines.push(`- ${s.dir} — ${s.reason}`);
		}
	}
	if (proposals !== undefined && proposals.entries.length > 0) {
		// proposedRoot resolves from the conversation's cwd too — under a
		// project linkBase, a relative `skills-proposed/` would point inside
		// the project, not the workspace.
		lines.push(
			"",
			`Pending proposals — drafts (the reviewer's or your own) under \`${proposedRoot}/\`, NOT installed:`,
			"do not follow their instructions yet. Install one only when the operator",
			`approves (move its directory into \`${skillsRoot}/\`); a discard means moving it to`,
			`\`${discardedRoot}/<name>.<timestamp>/\`, never deleting it or following it.`,
		);
		for (const e of proposals.entries) {
			const req = e.compatibility ? ` [${e.compatibility}]` : "";
			const path = linkBase === undefined ? e.path : join(linkBase, e.path);
			lines.push(`- ${e.name} — ${e.description}${req} (${path})`);
		}
	}
	return lines;
}

// Explicit invocation (ruling 2026-10-21): read a skill's SKILL.md for
// injection into the owning turn. The name is validated against the
// spec rule — it doubles as the traversal guard, since the catalog
// never lists a name that could escape the root. A missing skill (the
// operator deleted it mid-flight) is null, not an error: the marker
// stands alone and the turn lives.
export function readSkillBody(root: string, name: string): { body: string; bytes: number } | null {
	if (!hasUsableSkill(root, name)) return null;
	let body: string;
	try {
		body = readFileSync(join(root, name, "SKILL.md"), "utf8");
	} catch (err) {
		if (isErrno(err) && err.code === "ENOENT") return null;
		throw err;
	}
	return { body, bytes: Buffer.byteLength(body) };
}

// #316: a name resolves only if the loaded catalog keeps it. A skipped
// (malformed, mismatched) or capped-out entry never injects, whichever
// door names it.
export function hasUsableSkill(root: string, name: string): boolean {
	if (!NAME_RE.test(name)) return false;
	return loadCatalog(root).entries.some((entry) => entry.name === name);
}
