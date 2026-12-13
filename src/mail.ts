export interface MailHit {
	id: string;
	threadId: string;
	from: string;
	subject: string;
	date: string;
	snippet: string;
}

/** Thread context for a reply target — resolved through the gws-backed
 *  poller at send time (mail-gws.ts), never the send token. */
export interface ThreadContext {
	threadId: string;
	messageId: string | null;
}

export interface MailDraft {
	to: string[];
	cc?: string[];
	subject: string;
	body: string;
	threadId?: string;
}

export interface MailHistory {
	records: Array<{ id: string; ids: string[] }>;
	historyId: string;
}

export function compareHistoryIds(a: string, b: string): number {
	const x = BigInt(a);
	const y = BigInt(b);
	return x < y ? -1 : x > y ? 1 : 0;
}

/** The watcher's poll surface: history intersect + baseline + thread
 *  context. mail-gws.ts's gws reader in production, a fake at the
 *  edge in tests — structural, not nominal. */
export interface MailPoller {
	history(startHistoryId: string): Promise<MailHistory>;
	/** New matches since startHistoryId: history.list intersected with
	 *  the filter's list, oldest first, batched at whole history records
	 *  up to the per-tick cap. historyId in the result is the new
	 *  checkpoint — advance past it even when empty; a truncated batch
	 *  checkpoints at its last fired record so the remainder refires,
	 *  and an arrival the filter's search cannot confirm yet holds the
	 *  checkpoint below the head within a grace window (search-index
	 *  lag) instead of being skipped. */
	matches(history: MailHistory, filter: string, startHistoryId: string): Promise<{ hits: MailHit[]; historyId: string }>;
	/** Current mailbox history id — the no-fire baseline for a new filter. */
	profileHistoryId(): Promise<string>;
	/** Thread context for a reply target, or null when it doesn't exist. */
	threadFor(replyToId: string): Promise<ThreadContext | null>;
}

/** history.list 404 — the stored id expired off Google's window. The
 *  watcher catches this and re-baselines instead of firing. */
export class HistoryExpiredError extends Error {
	constructor() {
		super("gmail: stored history id expired — re-baseline");
		this.name = "HistoryExpiredError";
	}
}

/** The send POST may have been accepted by Gmail: transport failure
 *  (timeout/drop) or an unparseable 2xx. The caller must NOT release
 *  its claim or invite a retry — a second tap could deliver a copy. */
export class AmbiguousSendError extends Error {
	constructor(message: string, cause: unknown) {
		super(message, { cause });
		this.name = "AmbiguousSendError";
	}
}

// RFC 2047 encoded-words (=?charset?B|Q?text?=) — the shape non-ASCII
// subjects and display names arrive in. Undecodable words survive
// verbatim rather than vanishing.
export function decodeRfc2047(value: string): string {
	return value.replace(
		/=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g,
		(match, charset: string, enc: string, text: string) => {
			try {
				const bytes =
					enc.toLowerCase() === "b"
						? Buffer.from(text, "base64")
						: Buffer.from(
								text
									.replace(/_/g, " ")
									.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
										String.fromCharCode(Number.parseInt(hex, 16)),
									),
								"latin1",
							);
				// Bun types narrow TextDecoder's label to its Encoding union;
				// the runtime takes any WHATWG label and throws RangeError
				// otherwise — the catch turns that into a verbatim word.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- WHATWG label validated by the surrounding try/catch (RangeError falls back to verbatim)
				return new TextDecoder(charset.toLowerCase() as "utf-8", { fatal: false }).decode(bytes);
			} catch {
				return match;
			}
		},
	);
}

// Log fields carry the recipient domain, never the address or body.
export function domainOf(address: string): string {
	const at = address.lastIndexOf("@");
	return at === -1 ? "(invalid)" : address.slice(at + 1).toLowerCase() || "(invalid)";
}
