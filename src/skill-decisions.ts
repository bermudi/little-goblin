import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Message } from "./message.ts";
import { log } from "./log.ts";
import { parseSkill, readHead, skillProblem } from "./agent/skills.ts";
import { stagingRoot } from "./reviewer-staging.ts";
import type { SkillSourceRow } from "./skill-provenance.ts";
import { fileWithin } from "./stateview.ts";
import { isErrno } from "./errno.ts";
import { hiddenCharacter } from "./hidden-text.ts";
import { proposalFingerprint } from "./skill-fingerprint.ts";
import { lstatOrNull } from "./stat-or-null.ts";

export type SkillAction = "install" | "discard";

export function discardedRoot(workspaceDir: string): string {
	return join(workspaceDir, "skills-discarded");
}

export type SkillDecision =
	| { action: "install"; ok: true; replaced: boolean }
	| { action: "discard"; ok: true }
	| { action: SkillAction; ok: false; reason: string };

export interface SkillDecisionDeps {
	workspaceDir: string;
	skillsDir: string;
	proposedDir: string;
	/** Test door for the swap-trash timestamp. */
	now?(): Date;
	// Both optional: a pre-table proposal has no provenance row, and a
	// decision still lands when there's no thread to correct.
	forSkill?(skill: string): SkillSourceRow[];
	store?: { append(id: string, messages: Message[]): void };
	changed?: (conversationId: string) => void;
}

function permissionRefusal<T>(
	action: SkillAction,
	skill: string,
	dirs: readonly string[],
	run: () => T,
): T | { ok: false; reason: string } {
	try {
		return run();
	} catch (err) {
		if (!isErrno(err) || (err.code !== "EACCES" && err.code !== "EPERM")) throw err;
		const path = refusedPath(err);
		const shown = path === null ? skill : (fileWithin(dirs.filter((dir) => dir !== path), path) ?? path);
		return {
			ok: false,
			reason: `Can't ${action} ${skill}: permission denied on ${shown}. Fix its permissions, then try again.`,
		};
	}
}

const PARENT_WRITES = new Set(["mkdir", "rm", "rmdir", "unlink"]);

function refusedPath(e: NodeJS.ErrnoException): string | null {
	if (typeof e.path !== "string") return null;
	const dest = "dest" in e && typeof e.dest === "string" ? e.dest : null;
	const need =
		dest !== null || PARENT_WRITES.has(e.syscall ?? "") ? constants.W_OK | constants.X_OK : constants.X_OK;
	for (const dir of dest === null ? [dirname(e.path)] : [dirname(dest), dirname(e.path)]) {
		try {
			accessSync(dir, need);
		} catch {
			return highestBlocked(dir);
		}
	}
	return e.path;
}

function searchable(dir: string): boolean {
	try {
		accessSync(dir, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function highestBlocked(dir: string): string {
	let blocked = dir;
	while (dirname(blocked) !== blocked && !searchable(dirname(blocked))) blocked = dirname(blocked);
	return blocked;
}

function installProposal(
	deps: Pick<SkillDecisionDeps, "skillsDir" | "proposedDir" | "workspaceDir" | "now">,
	skill: string,
): { ok: true; replaced: boolean } | { ok: false; reason: string } {
	return permissionRefusal("install", skill, [deps.proposedDir, deps.skillsDir, deps.workspaceDir], () =>
		moveInstall(deps, skill),
	);
}

// lstat, never stat: a symlink parked on either path is operator state —
// never clobbered, never followed (same rule as the reviewer's swaps).
function moveInstall(
	deps: Pick<SkillDecisionDeps, "skillsDir" | "proposedDir" | "workspaceDir" | "now">,
	skill: string,
): { ok: true; replaced: boolean } | { ok: false; reason: string } {
	const proposed = join(deps.proposedDir, skill);
	const target = join(deps.skillsDir, skill);
	// Only absence is "gone" — permission or I/O failures are real
	// filesystem state and must surface, not be reported as gone.
	const proposedStats = lstatOrNull(proposed);
	if (proposedStats === null) return { ok: false, reason: "gone" };
	if (proposedStats.isSymbolicLink()) return { ok: false, reason: "proposal dir is a symlink" };
	proposalFingerprint(deps.proposedDir, skill);
	const broken = draftRefusal(proposed, skill) ?? hiddenRefusal(proposed, skill);
	if (broken !== null) return { ok: false, reason: broken };
	// Live copy not there at all — plain move. Anything but ENOENT
	// (an unreadable skills dir) is not "not there" — propagate.
	const targetStats = lstatOrNull(target);
	if (targetStats?.isSymbolicLink()) return { ok: false, reason: "live skill is a symlink" };
	mkdirSync(deps.skillsDir, { recursive: true });
	if (targetStats === null) {
		renameSync(proposed, target);
		return { ok: true, replaced: false };
	}
	const staging = stagingRoot(deps.workspaceDir);
	mkdirSync(staging, { recursive: true });
	const trash = join(
		staging,
		`.replaced-approve-${decisionTime(deps).getTime()}-${skill}`,
	);
	rmSync(trash, { recursive: true, force: true });
	renameSync(target, trash);
	try {
		renameSync(proposed, target);
	} catch (err) {
		// Rollback must not mask the original failure — a second throw
		// strands the live copy in staging (cleanupStaging keeps
		// .replaced-* entries precisely so this is recoverable).
		try {
			renameSync(trash, target);
		} catch (rbErr) {
			log.error("skill approve rollback failed — live copy stranded in staging", rbErr, {
				skill,
				trash,
				target,
			});
		}
		throw err;
	}
	try {
		rmSync(trash, { recursive: true, force: true });
	} catch (err) {
		// The swap succeeded: cleanup is not a decision failure.
		log.warn("skill approve replaced-copy cleanup failed", err, { skill, trash });
	}
	return { ok: true, replaced: true };
}

export function restoreCutInstalls(
	deps: Pick<SkillDecisionDeps, "skillsDir" | "proposedDir" | "workspaceDir">,
): void {
	const staging = stagingRoot(deps.workspaceDir);
	if (lstatOrNull(staging) === null) return;
	const parked = readdirSync(staging)
		.flatMap((name) => {
			const match = /^\.replaced-approve-(\d+)-(.+)$/.exec(name);
			return match === null ? [] : [{ path: join(staging, name), at: Number(match[1]), skill: match[2] ?? "" }];
		})
		.sort((a, b) => b.at - a.at);
	for (const { path, skill } of parked) {
		const target = join(deps.skillsDir, skill);
		try {
			if (lstatOrNull(target) !== null || lstatOrNull(join(deps.proposedDir, skill)) === null) continue;
			renameSync(path, target);
			log.warn("skill install was cut — live skill put back", { skill });
		} catch (err) {
			log.error("skill install was cut — live skill could not be put back", err, { skill, path });
		}
	}
}

function draftRefusal(proposed: string, skill: string): string | null {
	let head: string;
	try {
		head = readHead(join(proposed, "SKILL.md"));
	} catch (err) {
		if (!isErrno(err) || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) throw err;
		return `Can't install ${skill}: it has no SKILL.md. Add one, then try again.`;
	}
	const problem = skillProblem(head, skill);
	if (problem !== null) return `Can't install ${skill}: its SKILL.md is broken (${problem}). Fix it, then try again.`;
	const parsed = parseSkill(head);
	const found = "fm" in parsed ? hiddenCharacter(`${parsed.fm.description}\n${parsed.fm.compatibility ?? ""}`) : null;
	return found === null
		? null
		: `Can't install ${skill}: SKILL.md has hidden characters (${found}) that the review cannot show. Remove them, then try again.`;
}

function hiddenRefusal(proposed: string, skill: string, dir = proposed): string | null {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			const inside = hiddenRefusal(proposed, skill, path);
			if (inside !== null) return inside;
		}
		const bytes = entry.isFile() ? readFileSync(path) : null;
		const found = hiddenCharacter(entry.name) ??
			(bytes === null || (bytes.includes(0) && !/\.md$/i.test(entry.name)) ? null : hiddenCharacter(bytes.toString("utf8").replace(/^\uFEFF/, "")));
		if (found !== null) {
			return `Can't install ${skill}: ${relative(proposed, path)} has hidden characters (${found}) that the review cannot show. Remove them, then try again.`;
		}
	}
	return null;
}

function decisionTime(deps: Pick<SkillDecisionDeps, "now">): Date {
	return deps.now?.() ?? new Date();
}

function discardProposal(
	deps: Pick<SkillDecisionDeps, "proposedDir" | "workspaceDir" | "now">,
	skill: string,
): { ok: true; keptAs: string } | { ok: false; reason: string } {
	return permissionRefusal("discard", skill, [deps.proposedDir, deps.workspaceDir], () => moveDiscard(deps, skill));
}

function moveDiscard(
	deps: Pick<SkillDecisionDeps, "proposedDir" | "workspaceDir" | "now">,
	skill: string,
): { ok: true; keptAs: string } | { ok: false; reason: string } {
	const proposed = join(deps.proposedDir, skill);
	const stats = lstatOrNull(proposed);
	if (stats === null) return { ok: false, reason: "gone" };
	if (stats.isSymbolicLink()) return { ok: false, reason: "proposal dir is a symlink" };
	const root = discardedRoot(deps.workspaceDir);
	const rootStats = lstatOrNull(root);
	if (rootStats === null) mkdirSync(root, { recursive: true });
	if (rootStats?.isSymbolicLink()) return { ok: false, reason: "skills-discarded is a symlink" };
	if (rootStats !== null && !rootStats.isDirectory()) {
		return { ok: false, reason: "skills-discarded is not a directory" };
	}
	const stamp = decisionTime(deps).toISOString().replace(/[:.]/g, "-");
	const keptAs = `${skill}.${stamp}`;
	const target = join(root, keptAs);
	if (lstatOrNull(target) !== null) return { ok: false, reason: "discard target exists" };
	renameSync(proposed, target);
	return { ok: true, keptAs };
}

// logFields carries the door's context (conversation, actor) onto the
// line. Failures log too: "gone" is informational, anything else is a
// conflict worth a warn.
export function decideSkillProposal(
	deps: SkillDecisionDeps,
	skill: string,
	action: SkillAction,
	logFields: Record<string, unknown> = {},
): SkillDecision {
	if (action === "install") {
		const outcome = installProposal(deps, skill);
		if (outcome.ok) {
			log.info("skill proposal installed", { skill, replaced: outcome.replaced, ...logFields });
		} else if (outcome.reason === "gone") {
			log.info("skill proposal decision — proposal gone", { skill, action, ...logFields });
		} else {
			log.warn("skill proposal install conflict", {
				skill,
				reason: outcome.reason,
				...logFields,
			});
		}
		return { action, ...outcome };
	}
	const outcome = discardProposal(deps, skill);
	if (outcome.ok) {
		log.info("skill proposal discarded", { skill, keptAs: outcome.keptAs, ...logFields });
	} else if (outcome.reason === "gone") {
		log.info("skill proposal decision — proposal gone", { skill, action, ...logFields });
	} else {
		log.warn("skill proposal discard conflict", {
			skill,
			reason: outcome.reason,
			...logFields,
		});
	}
	return outcome.ok ? { action, ok: true } : { action, ...outcome };
}

// Matches the "skill proposal resolved: <name> — …" form reviewer events
// use.
export function skillResolutionText(
	decision: Extract<SkillDecision, { ok: true }>,
	skill: string,
): string {
	return decision.action === "install"
		? `skill proposal resolved: ${skill} — installed${decision.replaced ? " (replaced live copy)" : ""}`
		: `skill proposal resolved: ${skill} — discarded`;
}

// Append failures never un-decide — the log line already carries the
// decision.
export function appendSkillResolution(
	deps: Required<Pick<SkillDecisionDeps, "store">> & Pick<SkillDecisionDeps, "changed">,
	conversationId: string,
	text: string,
): void {
	try {
		deps.store.append(conversationId, [
			{ id: randomUUID(), role: "system", parts: [{ type: "text", text }] },
		]);
		deps.changed?.(conversationId);
	} catch (err) {
		log.warn("skill resolution history append failed", err, {
			conversation: conversationId,
		});
	}
}

// A skill with no provenance row — proposals from before the table
// existed — still decides; history just has nothing to correct.
export function resolveSkillProposal(
	deps: SkillDecisionDeps,
	skill: string,
	action: SkillAction,
): SkillDecision {
	const conversationId = deps.forSkill?.(skill)[0]?.conversationId ?? null;
	const decision = decideSkillProposal(
		deps,
		skill,
		action,
		conversationId === null ? {} : { conversation: conversationId },
	);
	const { store, changed } = deps;
	if (decision.ok && conversationId !== null && store !== undefined) {
		appendSkillResolution({ store, ...(changed === undefined ? {} : { changed }) }, conversationId, skillResolutionText(decision, skill));
	}
	return decision;
}
