// The viewer's wall is two layers — the router zod-validates every name,
// and the containment check re-verifies in realpath space: lexical
// traversal and symlink indirection (a linked file or a linked parent
// dir) both fail the prefix check. The viewer serves real files, never
// links — symlinked skill dirs don't list and can't be read; the agent
// catalog's sanctioned link-following is untouched. ENOENT degrades to
// null/[]; every other error propagates.

import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { isAbsolute, join, relative, sep } from "node:path";
import { loadCatalog, parseSkill, readHead } from "./agent/skills.ts";
import { LEVELS, log } from './log.ts';
import type { LogLevel } from './log.ts';
import { shownFingerprint } from "./skill-fingerprint.ts";
import { readSkillUsage } from "./skill-usage.ts";
import { diffSkill } from './skill-diff.ts';
import type { SkillDiff, SkillTreeFile } from './skill-diff.ts';
import { isErrno } from "./errno.ts";
import { errorMessage, isObject } from "./narrow.ts";

// ---------- skills ----------

export interface OperatorSkillItem {
	name: string;
	/** Files relative to the skill dir, sorted — SKILL.md first. */
	files: string[];
	sizeBytes: number;
	/** SKILL.md's mtime when present, else the dir's own. */
	updatedAt: string | null;
	/** SKILL.md frontmatter `description`; null when SKILL.md is missing or malformed. */
	description: string | null;
	/** The walk hit a cap — files/sizeBytes are a floor, not the whole tree. */
	truncated: boolean;
}

/** A parked proposal plus what it changes against the installed skill. */
export type ProposedSkillItem = OperatorSkillItem & { fingerprint: string | null } & (
		| { diff: SkillDiff; unreadable: null }
		| { diff: null; unreadable: string }
	);

export interface SkillsResponse {
	skills: OperatorSkillItem[];
	proposed: ProposedSkillItem[];
	/** The invocation picker's view: valid catalog entries, manual-only included. */
	catalog: PickerSkillItem[];
	/** The curator's clock — the usage sidecar joined on the catalog
	 *  rows plus managed-but-unrecorded names (curator-command.ts's
	 *  status view minus the anchor math). Absent when the sidecar
	 *  write path is not wired (tests). */
	usage?: SkillUsageRow[];
	/** The newest archived copy per name — the /curator restore menu. */
	archived?: ArchivedSkillItem[];
}

/** One sidecar row as the app shows it (state and counts; the pass's
 *  day math lives server-side, /curator status renders it). */
export interface SkillUsageRow {
	skill: string;
	state: "active" | "stale" | "archived";
	pinned: boolean;
	useCount: number;
	patchCount: number;
	lastUsedAt: string | null;
	lastPatchedAt: string | null;
}

/** One archived skill — the newest timestamp-suffixed copy per name. */
export interface ArchivedSkillItem {
	skill: string;
	/** The archived dir's name under workspace/skills-archive/. */
	dir: string;
}

// One picker row (ruling 2026-10-21): what an explicit invocation needs
// to be an informed choice — the body size especially, since skills run
// to six figures of bytes.
export interface PickerSkillItem {
	name: string;
	description: string;
	/** disable-model-invocation — unadvertised to the model, invocable by name. */
	manualOnly: boolean;
	/** SKILL.md's byte size — the injection cost of one invocation. */
	bodyBytes: number;
}

type CatalogProblems = Map<string, { msg: string; fields: Record<string, unknown> }>;

const loggedProblems = new Map<string, CatalogProblems>();

function logCatalogChanges(skillsDir: string, problems: CatalogProblems): void {
	const before = loggedProblems.get(skillsDir);
	for (const [key, { msg, fields }] of problems) {
		if (before?.has(key) !== true) log.warn(msg, fields);
	}
	for (const [key, { msg, fields }] of before ?? []) {
		if (!problems.has(key)) log.info("skill catalog problem cleared", { problem: msg, ...fields });
	}
	if (problems.size === 0) loggedProblems.delete(skillsDir);
	else loggedProblems.set(skillsDir, problems);
}

// Catalog entries + a stat — the picker is the one skills surface that
// must include manual-only entries (design/skills.md → Skill
// invocation). Malformed dirs the catalog skipped simply don't appear.
export function listPickerSkills(skillsDir: string): PickerSkillItem[] {
	const problems: CatalogProblems = new Map();
	const catalog = loadCatalog(skillsDir, (msg, fields) => {
		problems.set(JSON.stringify([msg, fields]), { msg, fields });
	});
	logCatalogChanges(skillsDir, problems);
	const items: PickerSkillItem[] = [];
	for (const e of catalog.entries) {
		let bodyBytes: number;
		try {
			bodyBytes = statSync(join(skillsDir, e.name, "SKILL.md")).size;
		} catch (err) {
			// ENOENT raced the scan — the skill is gone, not zero-sized.
			// Anything else is a real read failure, not an empty row.
			if (isErrno(err) && err.code === "ENOENT") continue;
			throw err;
		}
		items.push({
			name: e.name,
			description: e.description,
			manualOnly: e.manualOnly === true,
			bodyBytes,
		});
	}
	return items;
}

export interface SkillFileResponse {
	path: string;
	content: string;
}

// Skills are small by nature; a file above this is a mistake worth
// surfacing, not content to stream.
const TEXT_VIEW_CAP = 2 * 1024 * 1024;

// Skill dirs hold a handful of files; the bounds keep a pathological
// tree from turning one catalog read into a walk.
const MAX_SKILL_FILES = 200;
const MAX_SKILL_DEPTH = 3;

// A dir beyond MAX_SKILL_DEPTH is never opened — its contents count as
// skipped whether or not any exist.
function listFilesUnder(dir: string, rel: string, depth: number, out: string[]): boolean {
	if (out.length >= MAX_SKILL_FILES || depth > MAX_SKILL_DEPTH) return true;
	let entries: Dirent[];
	try {
		entries = readdirSync(join(dir, rel), { withFileTypes: true });
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return false;
		throw e;
	}
	let truncated = false;
	for (const entry of entries) {
		if (out.length >= MAX_SKILL_FILES) return true;
		const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
		if (entry.isDirectory()) truncated = listFilesUnder(dir, relPath, depth + 1, out) || truncated;
		else if (entry.isFile()) out.push(relPath);
	}
	return truncated;
}

// A skill the catalog would skip (no or bad frontmatter) still lists; it
// just has no description to show.
function skillDescription(skillMd: string): string | null {
	let head: string;
	try {
		head = readHead(skillMd);
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
	const parsed = parseSkill(head);
	return "fm" in parsed ? parsed.fm.description : null;
}

export function listSkillDir(dir: string): OperatorSkillItem[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return [];
		throw e;
	}
	const items: OperatorSkillItem[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		items.push(skillItem(dir, entry.name));
	}
	items.sort((a, b) => a.name.localeCompare(b.name));
	return items;
}

function skillItem(dir: string, name: string): OperatorSkillItem {
	const skillDir = join(dir, name);
	const files: string[] = [];
	const truncated = listFilesUnder(skillDir, "", 1, files);
	files.sort((a, b) => {
		if (a === "SKILL.md") return -1;
		if (b === "SKILL.md") return 1;
		return a.localeCompare(b);
	});
	let sizeBytes = 0;
	for (const f of files) {
		try {
			sizeBytes += statSync(join(skillDir, f)).size;
		} catch (e) {
			// ENOENT raced the walk; anything else is a real read
			// failure, not an empty catalog.
			if (!isErrno(e) || e.code !== "ENOENT") throw e;
		}
	}
	let updatedAt: string | null = null;
	try {
		updatedAt = statSync(join(skillDir, "SKILL.md")).mtime.toISOString();
	} catch (e) {
		if (!isErrno(e) || e.code !== "ENOENT") throw e;
		try {
			updatedAt = statSync(skillDir).mtime.toISOString();
		} catch (e2) {
			// Dir vanished mid-walk — list it without a timestamp.
			if (!isErrno(e2) || e2.code !== "ENOENT") throw e2;
		}
	}
	return {
		name,
		files,
		sizeBytes,
		updatedAt,
		truncated,
		description: skillDescription(join(skillDir, "SKILL.md")),
	};
}

// Every file of one real (non-linked) skill dir, read as bytes through
// the same containment wall as the viewer. null: no such skill dir.
function readSkillTree(
	base: string,
	name: string,
): { files: Map<string, SkillTreeFile>; truncated: boolean } | null {
	try {
		if (!lstatSync(join(base, name)).isDirectory()) return null;
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
	const skillDir = contained(base, name);
	if (skillDir === null) return null;
	const rels: string[] = [];
	const truncated = listFilesUnder(skillDir, "", 1, rels);
	const files = new Map<string, SkillTreeFile>();
	for (const rel of rels) {
		const full = contained(skillDir, rel);
		if (full === null) continue;
		try {
			const size = statSync(full).size;
			files.set(rel, size > TEXT_VIEW_CAP ? { tooLarge: size } : readFileSync(full));
		} catch (e) {
			if (!isErrno(e) || e.code !== "ENOENT") throw e;
		}
	}
	return { files, truncated };
}

export function fileWithin(dirs: readonly string[], path: string): string | null {
	for (const dir of dirs) {
		const rel = relative(dir, path);
		if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) return rel;
	}
	return null;
}

function unreadableProposal(err: unknown, skillsDir: string, proposedDir: string): string {
	const e = isErrno(err) ? err : null;
	const what =
		e?.code === "EACCES" || e?.code === "EPERM"
			? "permission denied"
			: typeof e?.code === "string"
				? e.code
				: errorMessage(err);
	const file = typeof e?.path === "string" ? fileWithin([proposedDir, skillsDir], e.path) : null;
	return file === null
		? `This proposal can't be read (${what}).`
		: `This proposal can't be read (${what} on ${file}).`;
}

const loggedUnreadable = new Map<string, string>();

const TOO_BIG_TO_COMPARE = `This skill has more than ${MAX_SKILL_FILES} files or folders nested deeper than ${MAX_SKILL_DEPTH}, so it can't be compared in full.`;

/** Parked proposals, each diffed against the installed skill of its name. */
export function listProposedSkills(skillsDir: string, proposedDir: string): ProposedSkillItem[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(proposedDir, { withFileTypes: true });
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return [];
		throw e;
	}
	const items: ProposedSkillItem[] = [];
	const problems = new Set<string>();
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const { name } = entry;
		const fingerprint = shownFingerprint(proposedDir, name);
		try {
			const item = { ...skillItem(proposedDir, name), fingerprint };
			const proposed = readSkillTree(proposedDir, name);
			// Vanished between the listing and the read — decided meanwhile.
			if (proposed === null) continue;
			const installed = readSkillTree(skillsDir, name);
			if (proposed.truncated || installed?.truncated === true) {
				items.push({ ...item, diff: null, unreadable: TOO_BIG_TO_COMPARE });
				continue;
			}
			items.push({
				...item,
				diff: diffSkill(installed?.files ?? null, proposed.files),
				unreadable: null,
			});
		} catch (err) {
			const unreadable = unreadableProposal(err, skillsDir, proposedDir);
			const key = `${proposedDir}\0${name}`;
			problems.add(key);
			if (loggedUnreadable.get(key) !== unreadable) {
				log.warn("skill proposal unreadable", { name, reason: unreadable });
				loggedUnreadable.set(key, unreadable);
			}
			items.push({
				name,
				fingerprint,
				files: [],
				sizeBytes: 0,
				updatedAt: null,
				truncated: false,
				description: null,
				diff: null,
				unreadable,
			});
		}
	}
	for (const key of loggedUnreadable.keys()) {
		if (key.startsWith(`${proposedDir}\0`) && !problems.has(key)) loggedUnreadable.delete(key);
	}
	items.sort((a, b) => {
		const at = a.updatedAt === null ? 0 : Date.parse(a.updatedAt);
		const bt = b.updatedAt === null ? 0 : Date.parse(b.updatedAt);
		const diff = (Number.isNaN(bt) ? 0 : bt) - (Number.isNaN(at) ? 0 : at);
		return diff !== 0 ? diff : a.name.localeCompare(b.name);
	});
	return items;
}

export function listSkills(skillsDir: string, proposedDir: string): SkillsResponse {
	return {
		skills: listSkillDir(skillsDir),
		proposed: listProposedSkills(skillsDir, proposedDir),
		catalog: listPickerSkills(skillsDir),
	};
}

/** The curator's read on the catalog — usage rows and the archived
 *  list, joined onto the listing the app already had. ENOENT on the
 *  sidecar or archive renders empty: curation telemetry is optional
 *  surface, not a listing failure. */
export function listSkillsWithUsage(
	skillsDir: string,
	proposedDir: string,
	archiveDir: string,
	usagePath: string,
	managed: ReadonlySet<string>,
): SkillsResponse {
	const base = listSkills(skillsDir, proposedDir);
	const file = readSkillUsage(usagePath);
	const names = new Set<string>([...managed, ...Object.keys(file.skills)]);
	const usage: SkillUsageRow[] = [];
	for (const skill of names) {
		const rec = file.skills[skill];
		if (rec === undefined) continue;
		usage.push({
			skill,
			state: rec.state,
			pinned: rec.pinned,
			useCount: rec.useCount,
			patchCount: rec.patchCount,
			lastUsedAt: rec.lastUsedAt,
			lastPatchedAt: rec.lastPatchedAt,
		});
	}
	usage.sort((a, b) => a.skill.localeCompare(b.skill));
	const archived = listArchivedSkills(archiveDir);
	return {
		...base,
		...(usage.length > 0 ? { usage } : {}),
		...(archived.length > 0 ? { archived } : {}),
	};
}

/** The newest archived copy per name — bare name wins over a stamp
 *  suffix, newest stamp wins among stamps. Pass the archive dir; the
 *  route owns paths. ENOENT renders empty. */
export function listArchivedSkills(archiveDir: string): ArchivedSkillItem[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(archiveDir, { withFileTypes: true });
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return [];
		throw e;
	}
	const byName = new Map<string, ArchivedSkillItem>();
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const stampIdx = entry.name.indexOf(".");
		const skill = stampIdx === -1 ? entry.name : entry.name.slice(0, stampIdx);
		const prev = byName.get(skill);
		// Newest wins: the stamp is lexicographically sortable ISO.
		if (prev === undefined || entry.name > prev.dir) byName.set(skill, { skill, dir: entry.name });
	}
	return [...byName.values()].sort((a, b) => a.skill.localeCompare(b.skill));
}

// The containment check every read funnels through, enforced in
// realpath space: a symlink at any component resolves to its target,
// and a target outside the base fails the prefix check — zod's regex
// at the router is the first gate, this is the one that actually holds.
// ENOENT on either side is null (a missing base renders empty); a
// symlink loop or other filesystem error propagates.
function contained(base: string, rel: string): string | null {
	let baseRes: string;
	let full: string;
	try {
		baseRes = realpathSync(base);
		full = realpathSync(join(base, rel));
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
	if (full !== baseRes && !full.startsWith(baseRes + sep)) return null;
	return full;
}

export class FileTooLargeError extends Error {
	readonly rel: string;
	readonly size: number;

	constructor(rel: string, size: number) {
		super(`file too large to view (${size} bytes): ${rel}`);
		this.rel = rel;
		this.size = size;
	}
}

// Oversized files throw — surface, never silently truncate.
export function readStateFile(base: string, rel: string): string | null {
	const full = contained(base, rel);
	if (full === null) return null;
	let st;
	try {
		st = statSync(full);
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
	if (!st.isFile()) return null;
	if (st.size > TEXT_VIEW_CAP) {
		throw new FileTooLargeError(rel, st.size);
	}
	try {
		return readFileSync(full, "utf8");
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
}

export function readSkillFile(
	skillsDir: string,
	proposedDir: string,
	origin: "skills" | "proposed",
	name: string,
	rel: string,
): SkillFileResponse | null {
	const base = origin === "skills" ? skillsDir : proposedDir;
	if (name.includes("/") || name.includes("\\") || name === "." || name === "..") return null;
	// Match the catalog: a linked skill directory is not a viewer skill.
	// Checking only the file would let a link redefine its trusted base.
	try {
		if (!lstatSync(join(base, name)).isDirectory()) return null;
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
	const skillDir = contained(base, name);
	if (skillDir === null) return null;
	const content = readStateFile(skillDir, rel);
	if (content === null) return null;
	return { path: `${name}/${rel}`, content };
}

// ---------- attachments ----------

export interface OperatorAttachmentItem {
	name: string;
	sizeBytes: number;
	updatedAt: string;
}

export interface AttachmentsResponse {
	files: OperatorAttachmentItem[];
}

export function listAttachments(dir: string): AttachmentsResponse {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return { files: [] };
		throw e;
	}
	const files: OperatorAttachmentItem[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		// persistAttachment stages uploads as dotfile temps that a later
		// rename settles — an in-flight temp is not an attachment.
		if (entry.name.startsWith(".")) continue;
		let st: Stats;
		try {
			st = statSync(join(dir, entry.name));
		} catch (e) {
			// Vanished between readdir and stat — absent, like a missing dir.
			if (isErrno(e) && e.code === "ENOENT") continue;
			throw e;
		}
		files.push({ name: entry.name, sizeBytes: st.size, updatedAt: st.mtime.toISOString() });
	}
	files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	return { files };
}

export function attachmentPath(dir: string, name: string): string | null {
	// Leading-dot names are persistAttachment's upload temps — never
	// servable, the same rule the composer read-back enforces.
	if (name.includes("/") || name.includes("\\") || name.startsWith(".")) return null;
	const full = contained(dir, name);
	if (full === null) return null;
	try {
		if (!statSync(full).isFile()) return null;
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
	return full;
}

// svg is deliberately absent: a top-level navigation would run SVG
// scripts in the app origin — it downloads instead.
export function attachmentContentType(name: string): string {
	const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
	const map: Record<string, string> = {
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		ogg: "audio/ogg",
		oga: "audio/ogg",
		opus: "audio/ogg",
		mp3: "audio/mpeg",
		wav: "audio/wav",
		m4a: "audio/mp4",
		mp4: "video/mp4",
		webm: "video/webm",
		pdf: "application/pdf",
		zip: "application/zip",
		txt: "text/plain; charset=utf-8",
		md: "text/plain; charset=utf-8",
		json: "application/json",
	};
	return map[ext] ?? "application/octet-stream";
}

// The route maps it to 413; nothing else catches it.
export class AttachmentTooLargeError extends Error {}

export interface AttachmentBytes {
	bytes: Buffer;
	contentType: string;
}

// Serving is a whole-file read — an unbounded one would let a single
// request buffer arbitrary bytes into the process.
export function readAttachmentBytes(
	dir: string,
	name: string,
	capBytes: number,
): AttachmentBytes | null {
	const full = attachmentPath(dir, name);
	if (full === null) return null;
	try {
		const st = statSync(full);
		if (st.size > capBytes) {
			throw new AttachmentTooLargeError(`attachment too large to serve (${st.size} bytes)`);
		}
		return { bytes: readFileSync(full), contentType: attachmentContentType(name) };
	} catch (e) {
		// Vanished between attachmentPath's stat and the read — absent.
		if (isErrno(e) && e.code === "ENOENT") return null;
		throw e;
	}
}

// ---------- identity files ----------

export interface IdentityFile {
	name: string;
	content: string | null;
}

export interface IdentityResponse {
	files: IdentityFile[];
}

export function identityFiles(workspaceDir: string): IdentityResponse {
	const names = ["SOUL.md", "USER.md", "AGENTS.md"];
	return {
		files: names.map((name) => ({ name, content: readStateFile(workspaceDir, name) })),
	};
}

// ---------- log tail ----------

export interface LogTailItem {
	ts: string | null;
	level: string;
	msg: string;
	/** Every other key of the record, as logged. Values are JSON, unvetted. */
	fields: Record<string, unknown>;
}

export interface LogTailResponse {
	lines: LogTailItem[];
	/** True when content existed beyond the scan window or the limit. */
	truncated: boolean;
	scannedBytes: number;
	/** Lines that passed the filters inside the scan window, before `limit`. */
	matched: number;
}

export interface LogTailOptions {
	limit: number;
	/** At least this severity (warn keeps warn and error); null/undefined keeps every level. */
	level?: LogLevel | null;
	/** Substring match against the raw line. */
	q?: string | null;
	/** Scan window from the end of the file; default 512 KiB. */
	windowBytes?: number;
}

const DEFAULT_LOG_WINDOW = 512 * 1024;

// A first line with no newline boundary inside the window is dropped as
// partial and reported via `truncated`, never guessed at; a torn write
// is dropped content, reported the same way.
export function tailLog(logFile: string, opts: LogTailOptions): LogTailResponse {
	const windowBytes = opts.windowBytes ?? DEFAULT_LOG_WINDOW;
	let size: number;
	try {
		size = statSync(logFile).size;
	} catch (e) {
		if (isErrno(e) && e.code === "ENOENT") {
			return { lines: [], truncated: false, scannedBytes: 0, matched: 0 };
		}
		throw e;
	}
	const start = Math.max(0, size - windowBytes);
	const len = size - start;
	const buf = Buffer.alloc(len);
	const fd = openSync(logFile, "r");
	let read: number;
	try {
		read = readSync(fd, buf, 0, len, start);
	} finally {
		closeSync(fd);
	}
	// A short read means the file shrank under stat — report truncation
	// rather than guess.
	const windowCut = start > 0 || read < len;
	const rawLines = buf.subarray(0, read).toString("utf8").split("\n");
	if (windowCut && rawLines.length > 0) rawLines.shift();

	const q = opts.q?.toLowerCase() ?? null;
	const qEscaped = q === null ? null : JSON.stringify(q).slice(1, -1);
	const level = opts.level ?? null;
	const matching: LogTailItem[] = [];
	// Parse before the filters: an unreadable line is dropped content
	// wherever it lands; a filtered-out record is intentional selection —
	// only the former is truncation.
	let discarded = 0;
	for (const line of rawLines) {
		if (line === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// A torn write leaves a half line — it counts as truncation so
			// the view never silently hides content.
			discarded++;
			continue;
		}
		if (!isObject(parsed)) {
			discarded++;
			continue;
		}
		if (q !== null && qEscaped !== null) {
			const raw = line.toLowerCase();
			if (!raw.includes(q) && !raw.includes(qEscaped)) continue;
		}
		const { ts, level: lv, msg, ...fields } = parsed;
		if (level !== null && !(typeof lv === "string" && isLevel(lv) && LEVELS[lv] >= LEVELS[level]))
			continue;
		matching.push({
			ts: typeof ts === "string" ? ts : null,
			level: typeof lv === "string" ? lv : "?",
			msg: typeof msg === "string" ? msg : "",
			fields,
		});
	}
	const limit = Math.max(1, opts.limit);
	const lines = matching.slice(-limit);
	return {
		lines,
		truncated: windowCut || discarded > 0 || matching.length > limit,
		scannedBytes: len,
		matched: matching.length,
	};
}

function isLevel(v: string): v is LogLevel {
	return Object.hasOwn(LEVELS, v);
}
