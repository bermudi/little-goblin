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

export function mailCheckpoint(historyId: string, fired: readonly string[] = []): string {
	return [historyId, ...fired].join(" ");
}

export function readMailCheckpoint(checkpoint: string): { historyId: string; fired: string[] } {
	const [historyId = "", ...fired] = checkpoint.split(" ");
	return { historyId, fired };
}

/** The watcher's poll surface: history intersect + baseline + thread
 *  context. mail-gws.ts's gws reader in production, a fake at the
 *  edge in tests — structural, not nominal. */
export interface MailPoller {
	history(startHistoryId: string): Promise<MailHistory>;
	matches(history: MailHistory, filter: string, checkpoint: string): Promise<{ hits: MailHit[]; historyId: string; fired?: string[] }>;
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
	return value
		.replace(/(\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bBqQ]\?[^?]*\?=)/g, "$1")
		.replace(/(?:=\?[^?\s]+\?[bBqQ]\?[^?]*\?=)+/g, decodeWords);
}

function decodeWords(run: string): string {
	const groups: { charset: string; raw: string; bytes: Buffer[] }[] = [];
	for (const [raw, charset = "", enc = "", text = ""] of run.matchAll(/=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g)) {
		const bytes =
			enc.toLowerCase() === "b"
				? Buffer.from(text, "base64")
				: Buffer.from(
						text
							.replace(/_/g, " ")
							.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
						"latin1",
					);
		const last = groups.at(-1);
		const label = charset.toLowerCase().replace(/\*.*$/, "");
		if (last !== undefined && last.charset === label && !last.charset.startsWith("iso-2022")) {
			last.raw += raw;
			last.bytes.push(bytes);
		} else {
			groups.push({ charset: label, raw, bytes: [bytes] });
		}
	}
	return groups
		.map(({ charset, raw, bytes }) => {
			try {
				// Bun types narrow TextDecoder's label to its Encoding union;
				// the runtime takes any WHATWG label and throws RangeError
				// otherwise — the catch turns that into a verbatim word.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- WHATWG label validated by the surrounding try/catch (RangeError falls back to verbatim)
				return new TextDecoder(charset as "utf-8", { fatal: false }).decode(Buffer.concat(bytes));
			} catch {
				return raw;
			}
		})
		.join("");
}

// Log fields carry the recipient domain, never the address or body.
export function domainOf(address: string): string {
	const at = address.lastIndexOf("@");
	return at === -1 ? "(invalid)" : address.slice(at + 1).toLowerCase() || "(invalid)";
}
