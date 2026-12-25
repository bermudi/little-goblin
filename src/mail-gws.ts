// gws owns its auth (`gws auth login`) — no tokens live here. Log lines
// carry action, filter/id, counts, exit code, ms — never bodies or
// snippets.

import { z } from "zod";
import { BoundaryError } from './boundary-error.ts';
import type { BoundaryKind } from './boundary-error.ts';
import { compareHistoryIds, decodeRfc2047, HistoryExpiredError } from './mail.ts';
import type { MailHistory, MailHit, MailPoller } from './mail.ts';
import { log } from "./log.ts";
import { boundedRun, spawnProc } from "./proc.ts";
import { str } from "./agent/tools/web.ts";

// One watcher tick fires once no matter how many matches — the batch
// cap bounds the per-tick get fan-out, oldest first.
const POLL_BATCH_CAP = 10;
// The intersection window: how many of the filter's recent matches the
// list call can see. A full page means arrivals older than the newest
// LIST_PAGE matches are invisible to the intersection — the search
// cannot confirm them, so the lag watermark below holds their records
// until the grace runs out, and the full page still gets a warn line.
const LIST_PAGE = 50;
// How many later-arriving history records an unconfirmed arrival may
// trail before it is treated as a non-match. History ids themselves are
// opaque — the API documents them as non-contiguous — so the grace is
// counted in records observed after the candidate, never as the
// numeric distance between ids. Long enough that a lagging search index
// gets several polls to surface the record again, short enough that a
// never-matching filter's cursor cannot trail the head indefinitely.
const LAG_GRACE_RECORDS = 50;

const GWS_TIMEOUT_MS = 30_000;
const GWS_MAX_OUTPUT = 1 << 20;

export interface GwsRunResult {
	code: number;
	stdout: string;
	stderr: string;
	truncated?: boolean;
	outputCapped?: boolean;
}
export type GwsRunner = (args: string[]) => Promise<GwsRunResult>;

const defaultRunner: GwsRunner = async (args) => {
	const proc = spawnProc(["gws", ...args]);
	const r = await boundedRun(proc, {
		timeoutMs: GWS_TIMEOUT_MS,
		maxOutput: GWS_MAX_OUTPUT,
	});
	return {
		code: r.exitCode ?? -1,
		stdout: r.stdout,
		// A killed run's real story is the timeout, not partial stderr.
		stderr: r.timedOut ? `gws timed out after ${GWS_TIMEOUT_MS}ms` : r.stderr,
		truncated: r.truncated,
		outputCapped: r.outputCapped ?? false,
	};
};

/** The gws-backed MailPoller — structurally a MailPoller (the watcher
 *  and the approval gate depend on the shape, not the name). */
export interface GwsMailReader extends MailPoller {}

// gws output shapes (raw Discovery JSON, --format json): load-bearing
// leaves are typed — a missing id or historyId is provider drift and
// must throw (parseOrThrow → ProviderError), not collapse to "" through
// str() and masquerade as success. Display-only fields (snippet,
// resultSizeEstimate) stay lenient — absence is a legitimate empty.

const historyMessageSchema = z
	.object({
		message: z.object({ id: z.string().min(1), threadId: z.string().min(1).optional() }).passthrough(),
	})
	.passthrough();

const historyIdSchema = z.string().regex(/^\d+$/);

const historyRecordSchema = z
	.object({
		id: historyIdSchema,
		messagesAdded: z.array(historyMessageSchema).optional(),
	})
	.passthrough();

const historyPageSchema = z
	.object({
		history: z.array(historyRecordSchema).optional(),
		historyId: historyIdSchema,
		nextPageToken: z.string().optional(),
	})
	.passthrough();

const messagesListSchema = z
	.object({
		messages: z
			.array(z.object({ id: z.string().min(1), threadId: z.string().min(1).optional() }).passthrough())
			.optional(),
		nextPageToken: z.string().optional(),
		resultSizeEstimate: z.unknown().optional(),
	})
	.passthrough();

const messageGetSchema = z
	.object({
		id: z.string().min(1),
		threadId: z.string().min(1),
		snippet: z.string().optional(),
		payload: z
			.object({
				headers: z
					.array(z.object({ name: z.string(), value: z.string() }).passthrough())
					.optional(),
			})
			.passthrough()
			.optional(),
	})
	.passthrough();

const profileSchema = z
	.object({
		historyId: historyIdSchema,
	})
	.passthrough();

function parseOrThrow<T>(action: string, schema: z.ZodType<T>, data: unknown): T {
	try {
		return schema.parse(data);
	} catch (err) {
		log.error("gws mail response shape invalid", err, { action, boundary: "gws", kind: "fatal" });
		throw new BoundaryError("gws", "fatal", `${action} returned an unexpected shape — ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`, { cause: err });
	}
}

function header(
	payload: { headers?: Array<{ name?: unknown; value?: unknown }> | undefined } | undefined,
	name: string,
): string {
	const headers = payload?.headers ?? [];
	const want = name.toLowerCase();
	for (const h of headers) {
		if (str(h.name).toLowerCase() === want) return decodeRfc2047(str(h.value));
	}
	return "";
}

function messageIdHeader(
	payload: { headers?: Array<{ name?: unknown; value?: unknown }> | undefined } | undefined,
): string | null {
	const headers = payload?.headers ?? [];
	for (const h of headers) {
		if (str(h.name).toLowerCase() !== "message-id") continue;
		const value = str(h.value).trim();
		// Printable ASCII only: no Unicode line break (NEL, U+2028/9) or control byte.
		if (/^<[\x21-\x3B\x3D\x3F-\x7E]+@[\x21-\x3B\x3D\x3F-\x7E]+>$/.test(value)) return value;
		log.warn("mail message-id rejected", {
			length: value.length,
			reason: /[\r\n\u0085\u2028\u2029]/.test(value) ? "line_break" : "invalid_format",
		});
		return null;
	}
	return null;
}

/** The API error code gws carried on stdout, if any (Google error
 *  envelope `{error:{code}}` — the unauthenticated probe showed code
 *  401 there). Empty when stdout isn't that shape. */
/** A gws failure carrying the API error code it failed with — callers
 *  match on the parsed code ("404" means history-expiry or a missing
 *  target), never on message substrings: the message embeds stderr for
 *  the log, and an unrelated failure mentioning 404 must not silently
 *  re-baseline or swallow. Empty code = no envelope. */
export class GwsApiError extends BoundaryError {
	constructor(
		message: string,
		public readonly apiCode: string,
	) {
		super("gws", gwsKind(apiCode), message);
		this.name = "GwsApiError";
	}
}

function gwsKind(code: string): BoundaryKind {
	const n = Number(code);
	if (n === 404) return "missing";
	if (n === 429 || n >= 500) return "transient";
	return "fatal";
}

const errorEnvelopeSchema = z.object({
	error: z.object({
		code: z.union([z.number(), z.string().trim().min(1)]),
	}),
});

function apiCode(stdout: string): string {
	if (stdout.trim() === "") return "";
	let raw: unknown;
	try {
		raw = JSON.parse(stdout);
	} catch (err) {
		log.warn("gws failure output is not JSON — no API code", { boundary: "gws", error: String(err) });
		return "";
	}
	const parsed = errorEnvelopeSchema.safeParse(raw);
	if (!parsed.success) {
		log.warn("gws failure output is not the API error envelope — no API code", {
			boundary: "gws",
			problem: z.prettifyError(parsed.error).slice(0, 200),
		});
		return "";
	}
	return String(parsed.data.error.code);
}

export function makeGwsReader(run: GwsRunner = defaultRunner): GwsMailReader {
	// One gws call, parsed as JSON. Non-zero exits become ProviderError
	// carrying the API code when stdout names one (`HTTP 404` — the
	// history-expiry and missing-target signals callers match on) or the
	// exit code otherwise. Stderr is truncated and whitespace-collapsed:
	// it names the fix (re-login, bad args), never mail content.
	async function gwsJson(
		args: string[],
		action: string,
		fields: Record<string, unknown>,
	): Promise<unknown> {
		const started = Date.now();
		let r: GwsRunResult;
		try {
			r = await run(args);
		} catch (err) {
			throw new BoundaryError("gws", "transient", `${action} could not spawn gws`, { cause: err });
		}
		const ms = Date.now() - started;
		const cutOff = (kind: BoundaryKind, why: string, cause?: unknown): BoundaryError => {
			log[kind === "fatal" ? "error" : "warn"]("gws mail output incomplete", undefined, {
				action, ...fields, status: r.code, ms, boundary: "gws", kind, why,
			});
			return new BoundaryError("gws", kind, `${action} failed — ${why}`, { cause });
		};
		if (r.outputCapped) throw cutOff("fatal", "gws printed more than 1 MiB and was stopped");
		if (r.code !== 0) {
			const code = apiCode(r.stdout);
			const detail = (r.stderr || "").replace(/\s+/g, " ").trim().slice(0, 300);
			const kind = gwsKind(code);
			log[kind === "fatal" ? "error" : "warn"]("gws mail call failed", {
				action, ...fields, status: r.code, ms, boundary: "gws", kind,
			});
			throw new GwsApiError(
				code !== ""
					? `${action} failed — HTTP ${code}${detail ? ` — ${detail}` : ""}`
					: `${action} failed — exit ${r.code}${detail ? ` — ${detail}` : ""}`,
				code,
			);
		}
		let data: unknown;
		try {
			data = JSON.parse(r.stdout) as unknown;
		} catch (err) {
			if (r.truncated) throw cutOff("transient", "gws output was cut off before the end", err);
			log.error("gws mail response was not JSON", err, { action, boundary: "gws", kind: "fatal" });
			throw new BoundaryError("gws", "fatal", `${action} returned non-JSON`, { cause: err });
		}
		log.info("gws mail call", { action, ...fields, status: r.code, ms });
		return data;
	}

	async function getMetadata(id: string): Promise<MailHit> {
		const data = await gwsJson(
			[
				"gmail",
				"users",
				"messages",
				"get",
				"--params",
				JSON.stringify({
					userId: "me",
					id,
					format: "METADATA",
					metadataHeaders: ["From", "Subject", "Date"],
				}),
				"--format",
				"json",
			],
			"meta.get",
			{ id },
		);
		const body = parseOrThrow("meta.get", messageGetSchema, data);
		return {
			// No request-id substitution: an id-less get is drift and threw
			// above — the hit's identity is the wire's, always.
			id: body.id,
			threadId: body.threadId,
			from: header(body.payload, "From"),
			subject: header(body.payload, "Subject"),
			date: header(body.payload, "Date"),
			snippet: str(body.snippet),
		};
	}

	async function history(startHistoryId: string): Promise<MailHistory> {
		const records: MailHistory["records"] = [];
		let latest = "";
		let pageToken = "";
		const seenTokens = new Set<string>();
		// Keep the records whole, in ascending id order: a capped batch
		// checkpoints at its last fired record so the unfired matches stay
		// ahead of the cursor instead of being skipped forever.
		do {
			const params: Record<string, unknown> = {
				userId: "me",
				startHistoryId,
				historyTypes: ["messageAdded"],
				...(pageToken !== "" ? { pageToken } : {}),
			};
			let data: unknown;
			try {
				data = await gwsJson(
					[
						"gmail",
						"users",
						"history",
						"list",
						"--params",
						JSON.stringify(params),
						"--format",
						"json",
					],
					"poll.history",
					{ startHistoryId },
				);
			} catch (err) {
				// Expired ids 404 — the only 404 here that means "re-baseline";
				// anything else propagates as a poll failure.
				if (err instanceof GwsApiError && err.apiCode === "404") {
					throw new HistoryExpiredError();
				}
				throw err;
			}
			const body = parseOrThrow("poll.history", historyPageSchema, data);
			latest = body.historyId || latest;
			for (const h of body.history ?? []) {
				const ids: string[] = [];
				for (const m of h.messagesAdded ?? []) {
					const id = m.message.id;
					if (id !== "") ids.push(id);
				}
				records.push({ id: h.id, ids });
			}
			pageToken = body.nextPageToken ?? "";
			if (pageToken !== "" && (seenTokens.has(pageToken) || seenTokens.size >= 100)) {
				throw new BoundaryError(
					"gws",
					"fatal",
					"history pagination repeated or exceeded 100 pages — cursor unchanged",
				);
			}
			if (pageToken !== "") seenTokens.add(pageToken);
		} while (pageToken !== "");
		log.info("mail poll history pages loaded", { pages: seenTokens.size + 1, records: records.length });
		records.sort((a, b) => compareHistoryIds(a.id, b.id));
		return { records, historyId: latest };
	}

	async function matches(
		history: MailHistory,
		filter: string,
		startHistoryId: string,
	): Promise<{ hits: MailHit[]; historyId: string }> {
		const records = history.records.filter((rec) => compareHistoryIds(rec.id, startHistoryId) > 0);
		const added = new Set(records.flatMap((r) => r.ids));
		if (added.size === 0) return { hits: [], historyId: history.historyId };
		// history.list takes no query — intersect the mailbox-wide
		// arrivals with the filter's own recent matches (newest first),
		// then present oldest first.
		const listData = await gwsJson(
			[
				"gmail",
				"users",
				"messages",
				"list",
				"--params",
				JSON.stringify({ userId: "me", q: filter, maxResults: LIST_PAGE }),
				"--format",
				"json",
			],
			"poll.list",
			{ filter },
		);
		const listBody = parseOrThrow("poll.list", messagesListSchema, listData);
		const matching = listBody.messages ?? [];
		if (matching.length >= LIST_PAGE) {
			// A truncated window would let a head checkpoint skip
			// arrivals invisible to the intersection — the log says so.
			log.warn(
				"mail poll filter list page full — matches older than the newest 50 may be skipped by this checkpoint",
				{
					filter,
					listed: matching.length,
				},
			);
		}
		const matched = matching.map((m) => m.id).filter((id) => added.has(id));
		matched.reverse();
		// Within a record, keep the oldest-first order the list established.
		const order = new Map(matched.map((id, i) => [id, i] as const));
		// Batch WHOLE records: taking a record takes all of its matches,
		// and the batch stops before the record that would push it past
		// the cap — that record re-arrives on the next poll from the
		// record-boundary checkpoint below.
		const batch: string[] = [];
		const lastRecord = new Map(records.flatMap((rec) => rec.ids.map((id) => [id, rec.id] as const)));
		let lastIncluded = "";
		let truncated = false;
		for (const rec of records) {
			const recListed = rec.ids.filter((id) => order.has(id));
			const recMatched = [...new Set(recListed)]
				.filter((id) => lastRecord.get(id) === rec.id)
				// oxlint-disable-next-line typescript/no-non-null-assertion -- the filter just above kept only ids order.has(id) holds
				.sort((a, b) => order.get(a)! - order.get(b)!);
			if (recMatched.length === 0) {
				if (recListed.length > 0) lastIncluded = rec.id;
				continue;
			}
			if (batch.length + recMatched.length > POLL_BATCH_CAP) {
				if (batch.length === 0) {
					// A single record's burst alone exceeds the cap — a record
					// is the smallest checkpoint unit, so the overflow can only
					// be skipped, never deferred. Fire the first cap-many,
					// advance past the record, and say exactly what was lost.
					batch.push(...recMatched.slice(0, POLL_BATCH_CAP));
					log.warn(
						`Gmail collapsed a burst into one history record — ${recMatched.length - POLL_BATCH_CAP} matches skipped`,
						{ filter, matched: recMatched.length, firing: POLL_BATCH_CAP },
					);
					lastIncluded = rec.id;
				}
				truncated = true;
				break;
			}
			batch.push(...recMatched);
			lastIncluded = rec.id;
		}
		// oxlint-disable-next-line typescript/no-non-null-assertion -- the batch holds only ids order has
		batch.sort((a, b) => order.get(a)! - order.get(b)!);
		const hits: MailHit[] = [];
		for (const id of batch) {
			try {
				hits.push(await getMetadata(id));
			} catch (err) {
				if (!(err instanceof BoundaryError)) throw err;
				if (err.kind === "transient") {
					log.warn("mail poll metadata transient failure — aborting batch", {
						filter, id, boundary: err.boundary, kind: err.kind,
					});
					throw err;
				}
				if (err.kind === "missing") {
					log.warn("mail poll message disappeared before metadata read", {
						filter, id, boundary: err.boundary, kind: err.kind,
					});
					continue;
				}
				log.error("mail poll message metadata failed", err, {
					filter, id, boundary: err.boundary, kind: err.kind,
				});
			}
		}
		// Truncated → the last fired record's id, so the unfired
		// remainder is still ahead of the cursor.
		if (truncated) return { hits, historyId: lastIncluded };
		// Search-index lag watermark: an arrival the filter's q search
		// does not show may be a match whose index entry lags the history
		// log, not a non-match — advancing the head over it would skip it
		// forever. Hold the checkpoint at the last seen-consistent
		// boundary: the record before the earliest unconfirmed arrival,
		// so that record re-arrives next poll and is offered to the
		// search again. The hold is bounded — once LAG_GRACE_RECORDS
		// later records have accrued past the candidate (counted from
		// this poll's list; a held checkpoint makes the list re-cover it
		// each poll, so the count only grows) the arrival has had its
		// chances and is treated as a non-match — and the hold never
		// crosses a fired record (records at or before the checkpoint
		// never re-arrive), so nothing already fired refires:
		// at-least-once without duplicates.
		const seen = new Set(matching.map((m) => m.id));
		let prev = "";
		let held = "";
		for (const [i, rec] of records.entries()) {
			if (lastIncluded !== "" && compareHistoryIds(rec.id, lastIncluded) <= 0) {
				prev = rec.id;
				continue;
			}
			if (rec.ids.every((id) => seen.has(id))) {
				prev = rec.id;
				continue;
			}
			if (records.length - 1 - i < LAG_GRACE_RECORDS) {
				// The earliest fresh unconfirmed record decides the hold;
				// later ones sit behind it and re-arrive with it.
				held = prev === "" ? startHistoryId : prev;
				break;
			}
			// Aged out — given up as a non-match, but keep scanning:
			// later records are newer and may still be within grace.
			prev = rec.id;
		}
		if (held !== "") {
			log.info(
				"mail poll checkpoint held — arrivals the filter list does not show yet may still be indexing",
				{ filter, boundary: held, head: history.historyId },
			);
			return { hits, historyId: held };
		}
		return { hits, historyId: history.historyId };
	}

	async function profileHistoryId(): Promise<string> {
		const data = await gwsJson(
			[
				"gmail",
				"users",
				"getProfile",
				"--params",
				JSON.stringify({ userId: "me" }),
				"--format",
				"json",
			],
			"profile.get",
			{},
		);
		const body = parseOrThrow("profile.get", profileSchema, data);
		return body.historyId;
	}

	async function threadFor(
		replyToId: string,
	): Promise<{ threadId: string; messageId: string | null } | null> {
		let data: unknown;
		try {
			data = await gwsJson(
				[
					"gmail",
					"users",
					"messages",
					"get",
					"--params",
					JSON.stringify({
						userId: "me",
						id: replyToId,
						format: "METADATA",
						metadataHeaders: ["Message-ID"],
					}),
					"--format",
					"json",
				],
				"reply.get",
				{ id: replyToId },
			);
		} catch (err) {
			// A missing reply target is model-actionable (don't thread a
			// ghost); anything else is a failure.
			if (err instanceof GwsApiError && err.apiCode === "404") return null;
			throw err;
		}
		const body = parseOrThrow("reply.get", messageGetSchema, data);
		const threadId = str(body.threadId);
		if (threadId === "") return null;
		const messageId = messageIdHeader(body.payload);
		return { threadId, messageId };
	}

	return { history, matches, profileHistoryId, threadFor };
}
