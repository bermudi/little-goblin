import type { Database } from "bun:sqlite";
import { z } from "zod";
import { appLink } from "./app-link.ts";
import { LITTLE_GOBLIN_BOT_ID } from "./bots.ts";
import { appRollDestinationOf } from "./conversation-app-rolling.ts";
import { appIdOf } from "./conversation-address.ts";
import { headOf } from "./text-head.ts";
import { tzAbbrev } from "./cron-words.ts";
import { log } from "./log.ts";

const problemSchema = z.enum([
	"submit_failed",
	"skipped_late",
	"turn_failed",
	"interrupted",
	"blocked",
	"needs_operator",
	"unconfirmed",
	"message",
	"report",
]);

const REPORT_SHOWN = 4000;

const descriptions: Record<z.infer<typeof problemSchema>, string> = {
	submit_failed: "could not start",
	skipped_late: "missed its allowed time window",
	turn_failed: "failed during execution",
	interrupted: "was interrupted",
	blocked: "reported a blocker",
	needs_operator: "needs your help",
	unconfirmed: "finished without confirming the task",
	message: "says",
	report: "says",
};

const alertSchema = z.object({
	run_id: z.number().int().positive(),
	program_id: z.number().int().positive(),
	scheduled_for: z.iso.datetime(),
	outcome: z.enum(["done", "no_change", "blocked", "needs_operator"]).nullable(),
	problem: problemSchema,
	message: z.string().nullable(),
	conversation_id: z.string().nullable(),
	reason: z.string().nullable(),
	has_reason: z.number(),
	run_chat_exists: z.number(),
	program_exists: z.number(),
	program_name: z.string().nullable(),
	bot_name: z.string().nullable(),
	reply: z.string().nullable(),
	target: z.string().nullable(),
	target_outside: z.number(),
	target_origins: z.string().nullable(),
	home: z.string().nullable(),
	chat_gone: z.number(),
});

type AlertRow = z.infer<typeof alertSchema>;

function homeChatSql(candidate: string): string {
	return `(SELECT h.id FROM conversations h
		WHERE h.id = ${candidate}
		  AND h.id GLOB 'app/*'
		  AND h.archived_at IS NULL
		  AND NOT EXISTS (
		      SELECT 1 FROM bot_chats owner
		      WHERE owner.conversation_id = h.id AND owner.bot_id <> '${LITTLE_GOBLIN_BOT_ID}'
		  ))`;
}

export function programRunHomeChat(db: Database, runId: number): string | null {
	const tables = db
		.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'program_runs')")
		.get();
	if (tables?.n !== 2) return null;
	const row = db
		.query<{ home: string | null }, [number]>(
			`SELECT ${homeChatSql(appRollDestinationOf("p.target"))} AS home
			 FROM program_runs r JOIN programs p ON p.id = r.program_id
			 WHERE r.id = ?`,
		)
		.get(runId);
	return row?.home ?? null;
}

export function programChatOnRecord(db: Database, target: string): boolean {
	return db.query<{ on_record: number }, [string]>(`SELECT ${offRecordSql("?1")} IS 0 AS on_record`).get(target)?.on_record === 1;
}

const noticeRouteSchema = z.object({
	home: z.string().nullable(),
	name: z.string().nullable(),
	bot_name: z.string().nullable(),
});

export function programNoticeRoute(db: Database, programId: number): { home: string | null; label: string } | null {
	const row = db
		.query<unknown, [number]>(
			`WITH route AS (
				SELECT p.name, p.target, ${appRollDestinationOf("p.target")} AS home_candidate,
					${offRecordSql("p.target")} IS 0 AS on_record
				FROM programs p WHERE p.id = ?
			)
			SELECT ${homeChatSql("route.home_candidate")} AS home,
				CASE WHEN route.on_record THEN route.name END AS name,
				CASE WHEN route.on_record THEN ${customBotSql("route.target")} END AS bot_name
			FROM route`,
		)
		.get(programId);
	if (row === null) return null;
	const { home, name, bot_name } = noticeRouteSchema.parse(row);
	const shown = plainName(name ?? "");
	const bot = plainName(bot_name ?? "");
	const owner = bot === "" ? "program" : `${bot}'s program`;
	return { home, label: shown === "" ? `${owner} #${programId}` : `${owner} "${shown}" (#${programId})` };
}

function offRecordSql(chat: string): string {
	return `(SELECT MAX(c.memory_excluded) FROM conversations c
			 WHERE c.id = ${chat} OR c.id GLOB ${chat} || ':*')`;
}

function customBotSql(chat: string): string {
	return `(SELECT b.name FROM bot_chats bc JOIN bots b ON b.id = bc.bot_id
			 WHERE bc.conversation_id = ${chat} AND bc.bot_id <> '${LITTLE_GOBLIN_BOT_ID}')`;
}

const ALERT_DETAIL = `WITH ran AS (
		SELECT a.*, p.name, p.target, p.id IS NOT NULL AS program_exists,
			COALESCE(r.chat_id, p.target) AS ran_in,
			COALESCE(r.chat_id, ${appRollDestinationOf("p.target")}) AS destination,
			${appRollDestinationOf("p.target")} AS home_candidate
		FROM program_run_alerts a
		LEFT JOIN programs p ON p.id = a.program_id
		LEFT JOIN program_runs r ON r.id = a.run_id
		WHERE a.run_id = ?
	), alert AS (
		SELECT ran.*,
			${offRecordSql("ran.ran_in")} IS 0 AS on_record,
			${customBotSql("ran.ran_in")} AS bot_name,
			${homeChatSql("ran.home_candidate")} AS home
		FROM ran
	)
	SELECT a.run_id, a.program_id, a.scheduled_for, a.problem, a.program_exists,
		r.outcome, r.conversation_id,
		CASE WHEN (a.on_record AND (r.conversation_id IS NULL OR c.memory_excluded = 0)) OR ${offRecordSql("a.home")} = 1
			THEN r.message END AS message,
		a.home,
		CASE WHEN a.on_record THEN a.name END AS program_name,
		CASE WHEN a.on_record THEN a.bot_name END AS bot_name,
		CASE WHEN a.on_record AND a.problem = 'report' AND r.conversation_id IS NULL THEN r.reply END AS reply,
		CASE WHEN a.on_record THEN a.destination END AS target,
		COALESCE(t.sources_tracked = 0 OR t.outside_mark_seq IS NOT NULL, 0) AS target_outside,
		t.outside_mark_origins AS target_origins,
		r.reason IS NOT NULL AS has_reason,
		CASE WHEN a.on_record AND c.sources_tracked = 1
			AND c.outside_mark_seq IS NULL AND c.memory_excluded = 0
			THEN r.reason END AS reason,
		c.id IS NOT NULL AS run_chat_exists,
		COALESCE(a.target GLOB 'app/*' AND r.conversation_id IS NULL AND t.id IS NULL, 0) AS chat_gone
	FROM alert a
	LEFT JOIN program_runs r ON r.id = a.run_id
	LEFT JOIN conversations c ON c.id = r.conversation_id AND c.program_run_id = r.id
	LEFT JOIN conversations t ON t.id = a.destination`;

export function installProgramAlerts(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS program_run_alerts (
		run_id INTEGER PRIMARY KEY,
		program_id INTEGER NOT NULL,
		scheduled_for TEXT NOT NULL,
		problem TEXT NOT NULL
	);
	DROP TRIGGER IF EXISTS program_run_terminal_alert;
	CREATE TRIGGER program_run_terminal_alert
	AFTER UPDATE OF status ON program_runs
	WHEN OLD.status IN ('starting', 'submitted')
	AND (NEW.status IN ('submit_failed', 'skipped_late', 'turn_failed', 'interrupted')
		OR (NEW.status = 'turn_completed' AND COALESCE(NEW.outcome, 'unconfirmed') NOT IN ('done', 'no_change'))
		OR (NEW.status = 'turn_completed' AND NEW.message IS NOT NULL AND NEW.conversation_id IS NOT NULL AND NEW.outcome IN ('done', 'no_change'))
		OR (NEW.status = 'turn_completed' AND NEW.reply IS NOT NULL AND NEW.conversation_id IS NULL AND NEW.outcome = 'done'))
	BEGIN
		INSERT OR REPLACE INTO program_run_alerts (run_id, program_id, scheduled_for, problem)
		VALUES (NEW.id, NEW.program_id, NEW.scheduled_for,
			CASE
				WHEN NEW.status = 'turn_completed' AND NEW.message IS NOT NULL AND NEW.conversation_id IS NOT NULL AND NEW.outcome IN ('done', 'no_change') THEN 'message'
				WHEN NEW.status = 'turn_completed' AND NEW.reply IS NOT NULL AND NEW.conversation_id IS NULL AND COALESCE(NEW.outcome, 'unconfirmed') IN ('done', 'unconfirmed') THEN 'report'
				WHEN NEW.status = 'turn_completed' THEN COALESCE(NEW.outcome, 'unconfirmed')
				ELSE NEW.status
			END);
	END;
	DROP TRIGGER IF EXISTS program_run_reopen_clears_alert;
	CREATE TRIGGER program_run_reopen_clears_alert
	AFTER UPDATE OF status ON program_runs
	WHEN NEW.status = 'starting' AND OLD.status NOT IN ('starting', 'submitted')
	BEGIN
		DELETE FROM program_run_alerts WHERE run_id = NEW.id;
	END;`);
}

function oneLine(text: string): string {
	return text.replace(/[\s\p{Cc}\p{Co}\u202A-\u202E\u2066-\u2069]+/gu, " ").trim();
}

export function plainName(text: string): string {
	return oneLine(text)
		.replace(/[[\]`*~<>]/g, "")
		.replace(/(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, "")
		.replaceAll('"', "'")
		.trim();
}

function programName(row: AlertRow): string {
	if (row.program_exists === 0) return "";
	return plainName(row.program_name ?? "");
}

function botName(row: AlertRow): string {
	if (row.program_exists === 0) return "";
	return plainName(row.bot_name ?? "");
}

function programLabel(row: AlertRow): string {
	if (row.program_exists === 0) return `Deleted program #${row.program_id}`;
	const name = programName(row);
	const bot = botName(row);
	const owner = bot === "" ? "Program" : `${bot}'s program`;
	return name === "" ? `${owner} #${row.program_id}` : `${owner} "${name}" (#${row.program_id})`;
}

function closeOpenFence(text: string): string {
	let open: string | null = null;
	for (const line of text.split("\n")) {
		const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		const marker = fence?.[1];
		if (marker === undefined) continue;
		const rest = fence?.[2] ?? "";
		if (open === null) {
			if (!(marker.startsWith("`") && rest.includes("`"))) open = marker;
		} else if (marker.startsWith(open[0] ?? "") && marker.length >= open.length && rest.trim() === "") {
			open = null;
		}
	}
	return open === null ? text : `${text}\n${open}`;
}

const BLOCK_START = /^ {0,3}(?:#{1,6} |[-*+] |\d{1,9}[.)] |> |\||```|~~~)/;

function afterLabel(text: string): string {
	const closed = closeOpenFence(text);
	return BLOCK_START.test(closed) ? `\n\n${closed}` : ` ${closed}`;
}

function cutReport(reply: string, bot: string): string {
	if (reply.length <= REPORT_SHOWN) return closeOpenFence(reply);
	const head = headOf(reply, REPORT_SHOWN);
	const at = Math.max(head.lastIndexOf("\n\n"), head.lastIndexOf("\n"));
	const kept = (at > 0 ? head.slice(0, at) : head).trimEnd();
	return `${closeOpenFence(kept)}\n\n… The rest is in ${bot}'s chat.`;
}

function reportText(row: AlertRow, publicUrl: string | undefined): string | null {
	const reply = row.reply?.trim() ?? "";
	const bot = botName(row);
	if (reply === "" || bot === "" || row.target === null) return null;
	const appId = appIdOf(row.target);
	const name = programName(row);
	const link = appId !== null && publicUrl !== undefined
		? `\n\n[Open ${bot}'s chat](${appLink(publicUrl, appId)})`
		: "";
	return `**${bot}${name === "" ? "" : ` · ${name}`}:**\n\n${cutReport(reply, bot)}${link}`;
}

function alertText(row: AlertRow, publicUrl: string | undefined): string | null {
	const { outcome, message, conversation_id } = row;
	let problem = row.problem;
	if (problem === "report") {
		const report = reportText(row, publicUrl);
		if (report !== null) return report;
		if (outcome !== null) return null;
		problem = "unconfirmed";
	}
	const prior =
		problem !== "message" && outcome && outcome !== problem
			? ` after reporting ${outcome.replaceAll("_", " ")}`
			: "";
	const stuck = outcome === "blocked" || outcome === "needs_operator";
	const said = conversation_id === null ? null : message;
	const wantsReason = said === null && row.has_reason === 1 && stuck;
	const detail = said ?? (wantsReason && row.reason !== null ? oneLine(row.reason) : null);
	const appId = conversation_id !== null && row.run_chat_exists === 1 ? appIdOf(conversation_id) : null;
	const chatLink = (label: string): string | null =>
		appId !== null && publicUrl !== undefined ? `[${label}](${appLink(publicUrl, appId)})` : null;
	const name = programName(row);
	if (problem === "message" && said !== null && name !== "") {
		const link = chatLink("See the run");
		return `**${name}:**${afterLabel(said)}${link === null ? "" : `\n\n${link}`}`;
	}
	if (problem === "message" && said === null) {
		const link = chatLink("Open the run's chat");
		return `${programLabel(row)} has news.\n\n${link ?? "Open Programs for its run history."}`;
	}
	const orphaned = problem === "submit_failed" && row.chat_gone === 1 && row.program_exists === 1;
	const at = new Date(row.scheduled_for);
	const when = at.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
	const zone = tzAbbrev(Intl.DateTimeFormat().resolvedOptions().timeZone, at);
	const next = [`Scheduled for ${when} ${zone}.`];
	const link = chatLink("Open the run's chat");
	if (link !== null) next.push(`${link}.`);
	if (row.program_exists === 0) next.push("It will not run again.");
	else if (orphaned) next.push("Delete it in Programs and ask for it again.");
	else if (wantsReason && detail === null) next.push("Open Programs to read the reason.");
	else next.push("Open Programs for its run history.");
	const cause = orphaned ? ": its chat was deleted" : "";
	const told = said === null ? (detail === null ? "." : `: ${detail}`) : `:${afterLabel(said)}`;
	return `${programLabel(row)} ${descriptions[problem]}${cause}${prior}${told}\n\n${next.join(" ")}`;
}

const originsSchema = z.array(z.string());

function isReport(row: AlertRow, publicUrl: string | undefined): boolean {
	return row.problem === "report" && reportText(row, publicUrl) !== null;
}

function outsideOrigins(row: AlertRow, publicUrl: string | undefined): string[] | null {
	if (row.problem !== "report" || row.target_outside === 0 || reportText(row, publicUrl) === null) return null;
	let known: string[] = [];
	try {
		known = originsSchema.parse(JSON.parse(row.target_origins ?? "[]"));
	} catch (err) {
		log.warn("bot report outside origins unreadable", err, { runId: row.run_id });
	}
	return ["bot-report", ...known, ...(known.length === 0 ? ["history:unknown"] : [])];
}

export interface AlertBell {
	runId: number;
	body: string;
}

function alertBell(row: AlertRow): AlertBell | null {
	const ownTurnRang = row.conversation_id === null && !["submit_failed", "skipped_late"].includes(row.problem);
	if (ownTurnRang) return null;
	const body = row.problem === "message"
		? "A scheduled job has news for you"
		: row.problem === "needs_operator"
			? "A scheduled job needs your help"
			: "A scheduled job had a problem";
	return { runId: row.run_id, body };
}

export function recordRunNotice(db: Database, runId: number, conversationId: string, messageId: string): void {
	db.run(
		"UPDATE program_runs SET notice_chat_id = ?1, notice_message_id = ?2 WHERE id = ?3",
		[conversationId, messageId, runId],
	);
}

export function flushProgramAlerts(
	db: Database,
	notify: (text: string, outside: string[] | null, report: boolean, home: string | null, runId: number) => void,
	publicUrl?: string,
	ring?: (bell: AlertBell) => void,
): void {
	const pending = db.query<{ run_id: number }, []>(
		"SELECT run_id FROM program_run_alerts ORDER BY run_id LIMIT 25",
	);
	const acknowledge = db.query("DELETE FROM program_run_alerts WHERE run_id = ?");
	const deliver = db.transaction((id: number): boolean => {
		const row = db.query<unknown, [number]>(ALERT_DETAIL).get(id);
		if (row === null) return false;
		let shown = true;
		let bell: AlertBell | null = null;
		const parsed = alertSchema.safeParse(row);
		if (!parsed.success) {
			log.error("invalid scheduled alert", parsed.error, { runId: id });
			notify(`Scheduled run #${id} has an unreadable result. Check Programs for details.`, null, false, null, id);
			bell = { runId: id, body: "A scheduled job had a problem" };
		} else {
			const text = alertText(parsed.data, publicUrl);
			shown = text !== null;
			if (text !== null) {
				const report = isReport(parsed.data, publicUrl);
				notify(text, outsideOrigins(parsed.data, publicUrl), report, report ? null : parsed.data.home, id);
				bell = alertBell(parsed.data);
			}
		}
		acknowledge.run(id);
		if (bell !== null) ring?.(bell);
		return shown;
	});
	for (const { run_id } of pending.all()) {
		try {
			log.info(
				deliver.immediate(run_id)
					? "scheduled execution alert delivered"
					: "scheduled execution alert not shown — nothing to say",
				{ runId: run_id },
			);
		} catch (err) {
			log.error("scheduled execution alert pending until next scan", err, { runId: run_id });
		}
	}
}
