import { Fragment, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, getToolName, isToolUIPart } from 'ai';
import type { ChatTransport, UIMessage } from 'ai';
import {
  ApiError,
  appSegment,
  branchConversation,
  errorDetail,
  getMessages,
  getPendingInputs,
  parseAppChatResponse,
  statusFailure,
  stopConversation,
  UNREADABLE_AFTER_CHANGE,
} from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { claimLostEdits, forgetPendingEdits, isUiParts, keepPendingEdit, pendingEdits } from "./pendingEdits.ts";
import { holdTab, liveTabs } from "./tabPresence.ts";
import { Outline } from "./Outline.tsx";
import { usePhoneWidth } from "./usePhoneWidth.ts";
import { DocViewerProvider } from "./docview.tsx";
import { NoteConversationContext } from "./markdown.tsx";
import { hasActionPart, hasUiPart, MessageParts } from "./chat/MessageParts.tsx";
import { placeSentMedia } from "./chat/sentMedia.ts";
import { useTranscriptFollow } from "./chat/useTranscriptFollow.ts";
import { QuoteFab } from './chat/QuoteFab.tsx';
import type { QuoteSpeaker } from './chat/QuoteFab.tsx';
import { Composer } from "./chat/Composer.tsx";
import type { ComposerPlace } from "./chat/composerPlace.ts";
import { draftFromMessages, draftToParts, isEmptyDraft, sameDraft, uploadState } from './chat/draft.ts';
import type { Draft } from './chat/draft.ts';
import { UserRow } from "./chat/UserRow.tsx";
import type { EditingMessage } from "./chat/UserRow.tsx";
import { PendingSteerActions, SteerBubble } from "./chat/SteerBubble.tsx";
import { continuedDurationMs, replySteerMarkers, segmentDraws, splitReply } from "./chat/steers.ts";
import type { SteerMarker } from "./chat/steers.ts";
import {
  ActionBar,
  FoldMark,
  foldStartExcerpt,
  MetaLine,
  messageText,
  quotaOf,
  turnMeta,
  isBotReport,
  unlandedMeta,
} from "./chat/MetaLine.tsx";
import { Age, messageCreatedAt, timeMarks } from "./chat/messageAge.tsx";
import type { AttachmentRef } from "../../src/agent/attachments.ts";
import type {
  AppCompactionMark,
  AppConfigView,
  AppConversationEvent,
  AppConversationMemoryView,
  AppLiveContext,
  AppPendingInput,
  AppRatedReply,
} from "../../src/http/app-wire.ts";
import { ResumeGate } from "./chat/resumeGate.ts";
import { describe, LoadFailed } from "./opsShared.tsx";
import { createTurnStore, isBusy, needsFreshConnection, replyStarted, useTurnView } from "./chat/turnView.ts";
import { makeSseParser } from "./sse.ts";
import { FEED_SILENCE } from "./live.ts";
import { useLiveStoreOrNull } from "./useLive.tsx";
import { useReplyRatings } from "./chat/useReplyRatings.ts";
import { androidPushBridge } from "./androidPush.ts";
import { notifyDone } from "./replyNotice.ts";
import { WorkHeader } from "./chat/WorkHeader.tsx";
import { LiveWork } from "./chat/LiveWork.tsx";
import { HandoverCard } from "./chat/HandoverCard.tsx";
import { HANDOVER_OPERATOR_PART, HANDOVER_STOP_PART, HANDOVER_WORK_PART, isHandoverCard } from "../../src/handover-message.ts";
import { firedReminders } from "../../src/tags.ts";
import { z } from "zod";
import { isObject } from "../../src/narrow.ts";

const pendingMessageSchema = z.looseObject({
  id: z.string(),
  role: z.string(),
  parts: z.array(z.looseObject({ type: z.string() })),
});

const pendingItemSchema = z.looseObject({
  id: z.string(),
  mode: z.enum(["steer", "followUp"]),
  message: z.unknown(),
  createdAt: z.string(),
  status: z.enum(["waiting", "notSent"]).optional(),
});

function isPendingMessage(value: unknown): value is AppPendingInput["message"] {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    (value.role === "user" || value.role === "assistant" || value.role === "system") &&
    Array.isArray(value.parts) &&
    value.parts.every((part: unknown) => isObject(part) && typeof part.type === "string")
  );
}

export function parsePendingItems(value: unknown): AppPendingInput[] {
  const parsed = z.looseObject({ items: z.array(pendingItemSchema) }).safeParse(value);
  if (!parsed.success)
    throw new Error(`bad pending input response: ${z.prettifyError(parsed.error)}`);
  return parsed.data.items.map((item) => {
    if (!isPendingMessage(item.message))
      throw new Error("bad pending input response: message shape");
    return {
      id: item.id,
      mode: item.mode,
      message: item.message,
      createdAt: item.createdAt,
      status: item.status ?? "waiting",
    };
  });
}

export function parseRemovedPendingIds(value: unknown): string[] {
  const parsed = z.looseObject({ removed: z.array(z.string()).default([]) }).safeParse(value);
  if (!parsed.success)
    throw new Error(`bad pending input response: ${z.prettifyError(parsed.error)}`);
  return parsed.data.removed;
}

export function parseDequeueParts(value: unknown): UIMessage["parts"] {
  const parsed = z.looseObject({ message: pendingMessageSchema }).safeParse(value);
  if (!parsed.success) throw new Error(UNREADABLE_AFTER_CHANGE, { cause: parsed.error });
  const parts: unknown = parsed.data.message.parts;
  if (!isUiParts(parts)) throw new Error(UNREADABLE_AFTER_CHANGE);
  return parts;
}

const conversationEventSchema = z.union([
  z.looseObject({ type: z.literal("state"), live: z.literal(false) }),
  z.looseObject({ type: z.literal("state"), live: z.literal(true), elapsedMs: z.number() }),
  z.looseObject({ type: z.literal("turn-start"), elapsedMs: z.number() }),
  z.looseObject({ type: z.literal("turn-end") }),
  z.looseObject({ type: z.literal("history") }),
  z.looseObject({ type: z.literal("pending") }),
  z.looseObject({ type: z.literal("rewound"), messageId: z.string(), replacedBy: z.string() }),
]);

export function parseConversationEvent(data: string): AppConversationEvent {
  const parsed = conversationEventSchema.safeParse(JSON.parse(data));
  if (!parsed.success) throw new Error(`bad conversation event: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export const DELIVERY_UNCONFIRMED = "Couldn’t confirm delivery. Check the chat before sending again.";
const EDIT_UNCONFIRMED = "The connection dropped. Your message is still waiting, or it comes back to the box.";
const OPTIMISTIC_PENDING = "optimistic-";
const deliveryWarnings = new Map<string, (() => void) | null>();
const EVENTS_RETRY_MS = 250;
const EVENTS_RETRY_MAX_MS = 3_000;
const READER_RETRY_MS = 1_000;
const BEHIND_NOTE_MS = 3_000;
const READ_RETRY_MS = 1_000;
const READ_RETRY_MAX_MS = 30_000;
interface HeldSteer {
	messageId: string;
	message: UIMessage;
	endedAtRead: number | null;
}
function endHeldSteers(entries: HeldSteer[], read: number): HeldSteer[] {
	let changed = false;
	const next = entries.map((entry) => {
		if (entry.endedAtRead !== null) return entry;
		changed = true;
		return { ...entry, endedAtRead: read };
	});
	return changed ? next : entries;
}
function dropEndedHeldSteers(entries: HeldSteer[], read: number): HeldSteer[] {
	const next = entries.filter(
		(entry) => entry.endedAtRead === null || read <= entry.endedAtRead,
	);
	return next.length === entries.length ? entries : next;
}

export function isConnectionDrop(error: unknown): boolean {
  return error instanceof TypeError && /fetch|network|load failed|input stream/i.test(error.message);
}

function sendFailureText(error: unknown, fallback: string): string {
  if (isConnectionDrop(error)) return DELIVERY_UNCONFIRMED;
  return error instanceof Error ? error.message : fallback;
}

// ---------- the chat ----------

export interface JumpTarget {
  messageId: string;
  n: number;
}

const FLASH_MS = 1200;

function messageRow(scroller: HTMLElement | null, messageId: string): HTMLElement | null {
  const rows = scroller?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [];
  return [...rows].find((row) => row.getAttribute("data-message-id") === messageId) ?? null;
}

function flashRow(row: HTMLElement, scroller: HTMLElement | null) {
  row.scrollIntoView({ block: scroller !== null && row.offsetHeight > scroller.clientHeight ? "start" : "center" });
  row.classList.add("quote-source-flash");
  setTimeout(() => row.classList.remove("quote-source-flash"), FLASH_MS);
}

function askNotifyPermission() {
  if (androidPushBridge() !== undefined) return;
  if (
    typeof Notification === "undefined" ||
    Notification.permission !== "default"
  )
    return;
  void Notification.requestPermission().catch(() => {});
}

export function mergeTranscript(
  current: UIMessage[],
  history: UIMessage[],
  discarded: (id: string) => boolean = () => false,
): UIMessage[] {
  const held = new Map(current.map((m) => [m.id, m]));
  const historyIds = new Set(history.map((m) => m.id));
  const merged = [
    ...history.map((message) => {
      const shown = held.get(message.id);
      return shown !== undefined && JSON.stringify(shown) === JSON.stringify(message)
        ? shown
        : message;
    }),
    ...current.filter((m) => !historyIds.has(m.id) && !discarded(m.id)),
  ];
  return merged.length === current.length && merged.every((m, i) => m === current[i])
    ? current
    : merged;
}

export interface OlderPages {
  messages: UIMessage[];
  start: number;
  cursor: string | null;
}

export function reconcileHistory(
  older: OlderPages,
  current: UIMessage[],
  history: OlderPages,
  stored: (id: string) => boolean,
  discarded: (id: string) => boolean,
): { older: OlderPages; messages: UIMessage[] } {
  const loaded = [...older.messages, ...current.filter((m) => stored(m.id))];
  const above = history.start - older.start;
  const first = history.messages[0];
  const intact = above > 0 && first !== undefined && loaded[above]?.id === first.id;
  if (!intact) {
    return {
      older:
        older.messages.length === 0 &&
        older.start === history.start &&
        older.cursor === history.cursor
          ? older
          : { messages: [], start: history.start, cursor: history.cursor },
      messages: mergeTranscript(current, history.messages, discarded),
    };
  }
  const paged = Math.min(older.messages.length, above);
  return {
    older:
      paged === older.messages.length
        ? older
        : { ...older, messages: older.messages.slice(0, paged) },
    messages: mergeTranscript(
      current,
      [...loaded.slice(paged, above), ...history.messages],
      discarded,
    ),
  };
}

export function rewindTranscript(
  messages: UIMessage[],
  event: { messageId: string; replacedBy: string },
): UIMessage[] {
  const index = messages.findIndex((message) => message.id === event.messageId);
  if (index === -1) return messages;
  return messages.slice(0, index + (event.replacedBy === event.messageId ? 1 : 0));
}

interface EditAttempt {
  id: string;
  draft: Draft;
  replaces: Set<string>;
}

const LOADING_SHAPE_AFTER_MS = 200;

function ChatLoading() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), LOADING_SHAPE_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="chat chat-loading">
      <div className="transcript">
        {shown && (
          <div className="transcript-inner">
            <span className="sr-only" role="status">Loading chat</span>
            <div className="chat-loading-shape" aria-hidden="true">
              <div className="skel chat-loading-asked" />
              <div className="skel" />
              <div className="skel skel-a" />
              <div className="skel chat-loading-asked" />
              <div className="skel" />
              <div className="skel" />
              <div className="skel skel-b" />
            </div>
          </div>
        )}
      </div>
      <div className="composer chat-loading-composer" aria-hidden="true" />
    </div>
  );
}

export function ChatView({
  token,
  conversationId,
  shared,
  onSharedApplied,
  title,
  seed,
  followAfter,
  onSeeded,
  firstSendUnconfirmed,
  onSendAccepted,
  onOpenNote,
  onBranched,
  onRoll,
  focusSignal,
  rollDisabled,
  rolling = false,
  notePins = false,
  onRollingAccepted,
  onFollowStarted,
  header,
  place,
  jumpTo,
  onJumped,
  onHistoryShown,
  eventSilence = FEED_SILENCE,
  deleted = false,
  now = Date.now(),
}: {
  token: string | null;
  conversationId: string;
  deleted?: boolean | undefined;
  shared?: { text: string; subject: string | null; files: File[]; n: number } | null | undefined;
  onSharedApplied?: ((n: number) => void) | undefined;
  title: string | null;
  // The message an empty-state send parked while its conversation was
  // being created — delivered once, on mount.
  seed: UIMessage["parts"] | null;
  followAfter?: string | undefined;
  onSeeded: () => void;
  firstSendUnconfirmed?: boolean | undefined;
  onSendAccepted?: (() => void) | undefined;
  // Note chips + fenced note cards navigate to the note page in-app.
  onOpenNote?: ((id: string) => void) | undefined;
  // A branch opened a new conversation — the host refreshes and opens it.
  onBranched?: ((id: string) => void) | undefined;
  onRoll?: (() => Promise<string | null>) | undefined;
  focusSignal?: number | undefined;
  rollDisabled?: boolean | undefined;
  rolling?: boolean;
  notePins?: boolean;
  onRollingAccepted?: ((id: string, rolled: boolean, messageId: string) => void) | undefined;
  onFollowStarted?: (() => void) | undefined;
  header?: ReactNode;
  place?: ComposerPlace | undefined;
  jumpTo?: JumpTarget | undefined;
  onJumped?: ((n: number) => void) | undefined;
  onHistoryShown?: ((conversationId: string, throughSeq: number, noticeSeq: number | null) => void) | undefined;
  eventSilence?: typeof FEED_SILENCE;
  now?: number;
}) {
  const [initial, setInitial] = useState<{
    messages: UIMessage[];
    start: number;
    olderCursor: string | null;
    ratings: AppRatedReply[];
    rateableMessageIds: string[];
    compactions: AppCompactionMark[];
    throughSeq?: number | undefined;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [focusOnce, setFocusOnce] = useState(focusSignal ?? 0);
  useEffect(() => {
    if (initial !== null && focusOnce !== 0) setFocusOnce(0);
  }, [initial, focusOnce]);
  const onLoadFailed = useEffectEvent((err: unknown) => {
    if (seed !== null && seed.length > 0) {
      setInitial({
        messages: [],
        start: 0,
        olderCursor: null,
        ratings: [],
        rateableMessageIds: [],
        compactions: [],
      });
      return;
    }
    setLoadError(err instanceof Error ? err.message : "history failed to load");
  });
  useEffect(() => {
    let live = true;
    getMessages(token, conversationId).then(
      (r) =>
        live &&
        setInitial({
          messages: r.messages,
          start: r.start ?? 0,
          olderCursor: r.olderCursor ?? null,
          ratings: r.ratings,
          rateableMessageIds: r.rateableMessageIds,
          compactions: r.compactions ?? [],
          throughSeq: r.throughSeq,
        }),
      (err: unknown) => {
        if (live) onLoadFailed(err);
      },
    );
    return () => {
      live = false;
    };
  }, [token, conversationId, loadAttempt]);

  if (loadError !== null)
    return (
      <div className="chat">
        <div className="transcript">
          <LoadFailed what="this chat" reason={loadError} onRetry={() => {
            setLoadError(null);
            setLoadAttempt((n) => n + 1);
          }} />
        </div>
      </div>
    );
  if (initial === null) return <ChatLoading />;
  return (
    <NoteConversationContext value={conversationId}>
      <Chat
        conversationId={conversationId}
        title={title}
        token={token}
        initial={initial.messages}
        initialStart={initial.start}
        initialOlderCursor={initial.olderCursor}
        initialRatings={initial.ratings}
        initialRateableIds={initial.rateableMessageIds}
        initialCompactions={initial.compactions}
        seed={seed}
        shared={shared}
        onSharedApplied={onSharedApplied}
        followAfter={followAfter}
        onSeeded={onSeeded}
        firstSendUnconfirmed={firstSendUnconfirmed}
        onSendAccepted={onSendAccepted}
        onOpenNote={onOpenNote}
        onBranched={onBranched}
        onRoll={onRoll}
        focusSignal={focusOnce}
        rollDisabled={rollDisabled}
        rolling={rolling}
        notePins={notePins}
        onRollingAccepted={onRollingAccepted}
        onFollowStarted={onFollowStarted}
        header={header}
        place={place}
        jumpTo={jumpTo}
        onJumped={onJumped}
        onHistoryShown={onHistoryShown}
        initialThroughSeq={initial.throughSeq}
        eventSilence={eventSilence}
        deleted={deleted}
        now={now}
      />
    </NoteConversationContext>
  );
}

function Chat({
  token,
  conversationId,
  shared,
  onSharedApplied,
  title,
  initial,
  initialStart,
  initialOlderCursor,
  initialRatings,
  initialRateableIds,
  initialCompactions,
  seed,
  followAfter,
  onSeeded,
  firstSendUnconfirmed,
  onSendAccepted,
  onOpenNote,
  onBranched,
  onRoll,
  focusSignal,
  rollDisabled,
  rolling = false,
  notePins = false,
  onRollingAccepted,
  onFollowStarted,
  header,
  place,
  jumpTo,
  onJumped,
  onHistoryShown,
  initialThroughSeq,
  eventSilence: { firstEventMs, byteMs },
  deleted,
  now,
}: {
  token: string | null;
  conversationId: string;
  shared?: { text: string; subject: string | null; files: File[]; n: number } | null | undefined;
  onSharedApplied?: ((n: number) => void) | undefined;
  title: string | null;
  initial: UIMessage[];
  // Absolute causal index of initial[0] — fold-mark indexes and the
  // paging cursor are transcript-absolute; the loaded base drops as
  // older pages prepend.
  initialStart: number;
  initialOlderCursor: string | null;
  initialRatings: AppRatedReply[];
  initialRateableIds: string[];
  initialCompactions: AppCompactionMark[];
  seed: UIMessage["parts"] | null;
  followAfter?: string | undefined;
  onSeeded: () => void;
  firstSendUnconfirmed?: boolean | undefined;
  onSendAccepted?: (() => void) | undefined;
  onOpenNote?: ((id: string) => void) | undefined;
  // A branch exists now — the host refreshes the rail and opens it.
  onBranched?: ((id: string) => void) | undefined;
  onRoll?: (() => Promise<string | null>) | undefined;
  focusSignal?: number | undefined;
  rollDisabled?: boolean | undefined;
  rolling?: boolean;
  notePins?: boolean;
  onRollingAccepted?: ((id: string, rolled: boolean, messageId: string) => void) | undefined;
  onFollowStarted?: (() => void) | undefined;
  header?: ReactNode;
  place?: ComposerPlace | undefined;
  jumpTo?: JumpTarget | undefined;
  onJumped?: ((n: number) => void) | undefined;
  onHistoryShown?: ((conversationId: string, throughSeq: number, noticeSeq: number | null) => void) | undefined;
  initialThroughSeq: number | undefined;
  eventSilence: typeof FEED_SILENCE;
  deleted: boolean;
  now: number;
}) {
  // The transport only reconnects; sends go through postChat. token
  // null = trust mode — the server wants no credential.
  // The SDK has no callback for "the resume found no live turn" (on
  // 204 the status never moves), so this wrapper is the seam that sees
  // the reconnect answer and feeds the gate.
  // A fresh conversation's seed skips only its first reconnect GET.
  // Captured at mount because the seed prop is cleared by onSeeded.
  const [gate] = useState(
    () => new ResumeGate(seed !== null && seed.length > 0),
  );
  const {
    ratings,
    ratingPending,
    ratingErrors,
    rateableIds,
    rate,
    applyRatingSnapshot,
  } = useReplyRatings(token, conversationId, initialRatings, initialRateableIds);
  // Fold pointers as transcript marks — a pill rides where each fold
  // ran, after the last message that existed then. Replaced wholesale
  // on every history read; a rewind's deleted marks must not linger.
  const [marks, setMarks] = useState<AppCompactionMark[]>(initialCompactions);
  const [older, setOlderState] = useState<OlderPages>({
    messages: [],
    start: initialStart,
    cursor: initialOlderCursor,
  });
  const olderNow = useRef(older);
  const setOlder = (next: OlderPages) => {
    olderNow.current = next;
    setOlderState(next);
  };
  const reads = useRef({ issued: 0, applied: 0, failed: 0, counted: 0, replace: false });
  const [readFailures, setReadFailures] = useState(0);
  const [throughSeq, setThroughSeq] = useState(initialThroughSeq);
  const [endsInNotice, setEndsInNotice] = useState(initial.at(-1)?.role === "system");
  const reportShown = useEffectEvent((seq: number, notice: boolean) => onHistoryShown?.(conversationId, seq, notice ? seq : null));
  useEffect(() => {
    if (throughSeq !== undefined) reportShown(throughSeq, endsInNotice);
  }, [throughSeq, endsInNotice]);
  const [storedAsOf] = useState(() => new Map(initial.map((m) => [m.id, 0])));
  const markStored = (ids: string[], read = reads.current.issued) => {
    for (const id of ids) storedAsOf.set(id, Math.max(read, storedAsOf.get(id) ?? 0));
  };
  const [olderLoading, setOlderLoading] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const readOlder = async (through?: string): Promise<boolean> => {
    const from = olderNow.current;
    if (from.cursor === null) return false;
    const revision = transcriptRevision.current;
    const read = ++reads.current.issued;
    anchorScroll.current = through === undefined ? (scrollRef.current?.scrollHeight ?? null) : null;
    const r = await getMessages(token, conversationId, from.cursor, through);
    if (
      revision !== transcriptRevision.current ||
      olderNow.current !== from ||
      r.start + r.messages.length !== from.start
    ) {
      anchorScroll.current = null;
      refreshTranscript();
      return false;
    }
    markStored(r.messages.map((m) => m.id), read);
    setOlder({
      messages: [...r.messages, ...from.messages],
      start: r.start,
      cursor: r.olderCursor,
    });
    if (read < reads.current.applied) return true;
    setMarks(r.compactions ?? []);
    applyRatingSnapshot(r.ratings, r.rateableMessageIds);
    return true;
  };
  const loadOlder = () => {
    if (olderNow.current.cursor === null || olderLoading) return;
    setOlderLoading(true);
    setOlderError(null);
    void readOlder()
      .catch((err: unknown) =>
        setOlderError(
          err instanceof Error ? err.message : "history failed to load",
        ),
      )
      .finally(() => setOlderLoading(false));
  };
  // Prepending a page must not jump the view: the scrollTop rides down
  // by the height the new rows added.
  const anchorScroll = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el !== null && anchorScroll.current !== null) {
      el.scrollTop += el.scrollHeight - anchorScroll.current;
      anchorScroll.current = null;
    }
  }, [older.messages.length]);
  // Rewriting a prompt is a rewind: everything from that message onward
  // is dropped on the server before the edited text becomes the next
  // turn. The backup exists only for an edit that fails while the
  // transcript refresh cannot reach the server; in every other failure
  // the durable history reconciles the view.
  const [editing, setEditing] = useState<EditingMessage | null>(
    null,
  );
  const editBackup = useRef<UIMessage[] | null>(null);
  const [editAttempts, setEditAttempts] = useState<EditAttempt[]>([]);
  const transcriptRevision = useRef(0);
  const confirm = useConfirm();
  // A branch is a copy in a new chat; the click opens it via the host's
  // navigation. Errors stay on the reply's action row.
  const [branchPending, setBranchPending] = useState<string | null>(null);
  const [branchErrors, setBranchErrors] = useState<Record<string, string>>({});
  const nativePush = androidPushBridge() !== undefined;
  const streamScope = useRef(new AbortController());
  const eventsScope = useRef<AbortController | null>(null);
  const reopenEvents = useRef<((delayMs: number) => void) | null>(null);
  const [eventsUp, setEventsUp] = useState(true);
  const sentHere = useRef(false);
  const transport = useMemo<ChatTransport<UIMessage>>(() => {
    const base = new DefaultChatTransport({
      api: "/api/app/chat",
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wrapper only merges the abort scope signal and words a refusal; DefaultChatTransport requires the full fetch type
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const signals = [streamScope.current.signal];
        if (init?.signal != null) signals.push(init.signal);
        const response = await fetch(input, { ...init, signal: AbortSignal.any(signals) });
        if (response.ok) return response;
        const detail: unknown = await response.json().catch(() => null);
        throw new Error(errorDetail(detail, statusFailure("Couldn't reload this reply", response.status)));
      }) as typeof fetch,
      // Resumable streams: on mount, useChat(resume) asks the
      // transport to reconnect to a live turn — the GET returns the
      // wire's replay + tail, or 204 when nothing is running and
      // history stands. The URL is ours, not the SDK's default
      // append, so the conversation id keeps the app channel's
      // shape.
      prepareReconnectToStreamRequest: ({ id }) => ({
        api: `/api/app/conversations/${appSegment(id)}/stream`,
      }),
    });
    return {
      resumeStreamIsReplay: base.resumeStreamIsReplay,
      sendMessages: (options) => {
        sentHere.current = true;
        return base.sendMessages(options);
      },
      reconnectToStream: async (options) => {
        sentHere.current = false;
        if (nativePush && document.visibilityState === "hidden") return null;
        const { skipNetwork } = gate.beginReconnect();
        try {
          // The seeded first reconnect answers "nothing live" without a
          // GET or reconcile: a just-created conversation has neither.
          const stream = skipNetwork
            ? null
            : await base.reconnectToStream(options);
          if (!skipNetwork) gate.reconnectAnswered(stream !== null);
          // null is the server's 204 — nothing is live, and the runtime
          // persists each reply before it retires the wire, so durable
          // history is already final. The mount-time snapshot may be
          // older than that; the view reconciles.
          return stream;
        } finally {
          gate.probeSettled();
        }
      },
    };
  }, [token, gate, nativePush]);
  // The running turn's window occupancy — each model step pushes it over
  // the wire as a transient data-context part (never persisted). The
  // gauge shows it while busy; cleared when a new turn starts so a fresh
  // turn never wears the previous turn's last figure.
  const [liveCtx, setLiveCtx] = useState<AppLiveContext | null>(null);
  const {
    messages,
    status,
    error,
    stop,
    setMessages,
    resumeStream,
  } = useChat({
    id: conversationId,
    messages: initial,
    transport,
    // Reconnect to a live turn on mount: a reload mid-turn resumes the
    // in-flight reply instead of showing a finished-looking chat whose
    // next send would steer a ghost turn.
    resume: true,
    onData: (part) => {
      if (part.type !== "data-context") return;
      const emptyData: Record<string, unknown> = {};
      const d: Record<string, unknown> = isObject(part.data) ? part.data : emptyData;
      const num = (v: unknown) => (typeof v === "number" ? v : null);
      const quota = quotaOf(d.quota);
      setLiveCtx({
        input: num(d.input),
        cacheRead: num(d.cacheRead),
        ...(quota !== undefined ? { quota } : {}),
      });
    },
    onFinish: ({ message, isAbort, isError }) => {
      gate.readerEnded();
      // The edit's server-side answer is final now — a later
      // onError must not resurrect the pre-edit transcript. The
      // SDK fires this on errored turns too, so the done-bell
      // waits for a real finish and the re-sync covers both.
      editBackup.current = null;
      // An aborted reader is not a finished reply — the bell belongs to the real finish.
      if (!isAbort && !isError) notifyDone(title ?? "", messageText(message), conversationId, sentHere.current);
      // Durable history is reconciled by the independent turn-end event.
    },
    onError: (err) => {
      gate.readerEnded();
      if (isConnectionDrop(err)) reopenEvents.current?.(READER_RETRY_MS);
      // The durable transcript is the truth in every failure mode: a
      // refused request never reached the store (the tail stands
      // there), and a post-commit failure already deleted it — only
      // the server knows which, so reconcile from it — by REPLACE,
      // not merge: the optimistic replacement carries a client id
      // the store never saw, and a merge would keep it beside the
      // original exchange the server still holds. The pre-edit
      // backup covers a refresh that cannot get there.
      const backup = editBackup.current;
      editBackup.current = null;
      if (backup === null) return;
      void reloadTranscript("replace", backup);
    },
  });
  const reloadTranscript = (mode: "merge" | "replace", fallback?: UIMessage[]) => {
    const revision = transcriptRevision.current;
    const read = ++reads.current.issued;
    return getMessages(token, conversationId).then(
      (r) => {
        if (revision !== transcriptRevision.current || read < reads.current.applied) return r.messages;
        reads.current.applied = read;
        if (read > reads.current.failed) {
          reads.current.replace = false;
          setReadFailures(0);
        }
        setMessages((current) => {
          const next = reconcileHistory(
            olderNow.current,
            current,
            { messages: r.messages, start: r.start ?? 0, cursor: r.olderCursor ?? null },
            (id) => storedAsOf.has(id),
            (id) => mode === "replace" || (storedAsOf.get(id) ?? read) < read,
          );
          setOlder(next.older);
          return next.messages;
        });
        markStored(r.messages.map((m) => m.id), read);
        applyRatingSnapshot(r.ratings, r.rateableMessageIds);
        setMarks(r.compactions ?? []);
        setThroughSeq(r.throughSeq);
        setEndsInNotice(r.messages.at(-1)?.role === "system");
        setHeldSteers((current) => dropEndedHeldSteers(current, read));
        return r.messages;
      },
      (err: unknown) => {
        console.warn("history re-read failed", err);
        if (fallback !== undefined) setMessages(fallback);
        if (revision !== transcriptRevision.current || read < reads.current.applied) return null;
        if (mode === "replace") reads.current.replace = true;
        reads.current.failed = Math.max(reads.current.failed, read);
        if (read <= reads.current.counted) return null;
        reads.current.counted = reads.current.issued;
        setReadFailures((n) => n + 1);
        return null;
      },
    );
  };
  const retryRead = useEffectEvent(() => {
    void reloadTranscript(reads.current.replace && status !== "streaming" && status !== "submitted" ? "replace" : "merge");
  });
  useEffect(() => {
    if (readFailures === 0) return;
    const timer = setTimeout(
      () => retryRead(),
      Math.min(READ_RETRY_MS * 2 ** (readFailures - 1), READ_RETRY_MAX_MS),
    );
    return () => clearTimeout(timer);
  }, [readFailures]);
  const refreshTranscript = () => {
    void reloadTranscript("merge");
  };
  const unstoredReplies = (rows: UIMessage[]) =>
    rows.filter((m) => m.role === "assistant" && !storedAsOf.has(m.id)).map((m) => m.id);
  const settleEarlierReplies = useEffectEvent(() => {
    if (status !== "streaming" || messages.at(-1)?.role !== "assistant") return;
    const earlier = unstoredReplies(messages.slice(0, -1));
    if (earlier.length === 0) return;
    markStored(earlier);
    refreshTranscript();
  });
  const newestId = messages.at(-1)?.id;
  useEffect(() => settleEarlierReplies(), [newestId, status]);
  const [pendingItems, setPendingItems] = useState<AppPendingInput[]>([]);
  const [heldSteers, setHeldSteers] = useState<HeldSteer[]>([]);
  const endHeld = () => {
    const read = reads.current.issued;
    setHeldSteers((current) => endHeldSteers(current, read));
  };
  const prevPendingRef = useRef<AppPendingInput[]>([]);
  const removedPendingIds = useRef(new Set<string>());
  const requestedSteerRefreshes = useRef(new Set<string>());
  const seenPendingTurns = useRef(new Map<string, number>());
  const turnGeneration = useRef(0);
  const [pendingReadFailed, setPendingReadFailed] = useState<string | null>(null);
  const [draftRestore, setDraftRestore] = useState<{
    messages: UIMessage["parts"][];
    source?: "pending-edit";
    ids?: string[];
    messageIds?: string[];
  } | null>(null);
  const restoredMessageIds = useRef(new Set<string>());
  const takenPendingIds = useRef(new Set<string>());
  const dequeuingPendingIds = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    void holdTab();
    return () => {
      alive.current = false;
    };
  }, []);
  const refreshPending = () => {
    void getPendingInputs(token, conversationId)
      .then((value) => {
        const items = parsePendingItems(value);
        for (const id of parseRemovedPendingIds(value)) removedPendingIds.current.add(id);
        setPendingItems(items);
        setPendingReadFailed(null);
        void returnLostEdits(items);
      })
      .catch((err: unknown) => {
        console.warn("pending input read failed", err);
        setPendingReadFailed(describe(err));
      });
  };
  const refreshPendingOnMount = useEffectEvent(() => refreshPending());
  useEffect(() => {
    refreshPendingOnMount();
  }, [conversationId, token]);
  useEffect(() => {
    setMarks(initialCompactions);
  }, [initialCompactions]);

  const [turnStore] = useState(() => createTurnStore());
  const [resumed, setResumed] = useState(0);
  const onResume = useEffectEvent(() => {
    if (document.visibilityState !== "visible") {
      if (nativePush) {
        eventsScope.current?.abort();
        streamScope.current.abort();
      }
      return;
    }
    if (nativePush && streamScope.current.signal.aborted) {
      streamScope.current = new AbortController();
    }
    setResumed((n) => n + 1);
    refreshTranscript();
    refreshPending();
  });
  useEffect(() => {
    const resume = () => onResume();
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, []);

  useEffect(() => {
    if (nativePush && document.visibilityState === "hidden") return;
    const controller = new AbortController();
    eventsScope.current = controller;
    let retry = EVENTS_RETRY_MS;
    let firstState = resumed === 0;
    let connected = false;
    let attempt = new AbortController();
    let wake = () => {};
    const onOnline = () => {
      retry = EVENTS_RETRY_MS;
      attempt.abort();
      wake();
    };
    const reopen = (delayMs: number) => {
      if (!connected) return;
      retry = delayMs;
      attempt.abort();
    };
    window.addEventListener("online", onOnline);
    reopenEvents.current = reopen;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const expectWithin = (ms: number) => {
      clearTimeout(silence);
      silence = setTimeout(() => {
        console.warn("conversation events went silent; reconnecting");
        streamScope.current.abort();
        streamScope.current = new AbortController();
        attempt.abort();
      }, ms);
    };
    const run = async () => {
      while (!controller.signal.aborted) {
        attempt = new AbortController();
        expectWithin(firstEventMs);
        setEventsUp(false);
        turnStore.dispatch({ type: "connect" });
        try {
          const response = await fetch(
            `/api/app/conversations/${appSegment(conversationId)}/events`,
            {
              headers: token === null ? {} : { authorization: `Bearer ${token}` },
              signal: AbortSignal.any([controller.signal, attempt.signal]),
            },
          );
          if (!response.ok || response.body === null) throw new Error(`events failed (${response.status})`);
          const parse = makeSseParser((data) => {
            const event = parseConversationEvent(data);
            retry = EVENTS_RETRY_MS;
            connected = true;
            setEventsUp(true);
            onConversationEvent(event, firstState);
            if (event.type === "state" && firstState) firstState = false;
          });
          const reader = response.body.getReader();
          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (controller.signal.aborted) return;
            if (done) break;
            parse(value);
            if (connected) expectWithin(byteMs);
          }
        } catch (err) {
          attempt.abort();
          if (controller.signal.aborted) return;
          console.warn("conversation events disconnected", err);
        }
        clearTimeout(silence);
        connected = false;
        firstState = false;
        setEventsUp(false);
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, retry);
        });
        retry = Math.min(retry * 2, EVENTS_RETRY_MAX_MS);
      }
    };
    void run();
    return () => {
      clearTimeout(silence);
      controller.abort();
      window.removeEventListener("online", onOnline);
      if (reopenEvents.current === reopen) reopenEvents.current = null;
      eventsScope.current = null;
    };
  }, [token, conversationId, resumed, nativePush, turnStore, firstEventMs, byteMs]);

  const scrollRef = useRef<HTMLDivElement>(null);
  // The outline rail is a pointer/keyboard affordance — phones don't
  // hover, so it never mounts there (the stylesheet hides it too).
  const phone = usePhoneWidth();
  const [quote, setQuote] = useState<{
    text: string;
    speaker: QuoteSpeaker | null;
    messageId: string | null;
    n: number;
  }>({
    text: "",
    speaker: null,
    messageId: null,
    n: 0,
  });
  const contentRef = useRef<HTMLDivElement>(null);
  const follow = useTranscriptFollow(scrollRef, contentRef, followAfter);
  const turn = useTurnView(turnStore);
  const busy = isBusy(turn);
  const refreshPendingSteer = useEffectEvent(() => refreshTranscript());
  const endHeldOnIdle = useEffectEvent(() => endHeld());
  useLayoutEffect(() => {
    const previous = prevPendingRef.current;
    prevPendingRef.current = pendingItems;
    if (!busy) endHeldOnIdle();
    const currentIds = new Set(pendingItems.map((item) => item.message.id));
    const gone = previous.filter(
      (item) =>
        item.mode === "steer" &&
        item.status !== "notSent" &&
        !currentIds.has(item.message.id),
    );
    const holds: HeldSteer[] = [];
    const read = reads.current.issued;
    let needsRefresh = false;
    for (const item of gone) {
      const seenTurn = seenPendingTurns.current.get(item.message.id);
      seenPendingTurns.current.delete(item.message.id);
      if (removedPendingIds.current.has(item.id)) continue;
      const sameTurn = busy && seenTurn !== undefined && seenTurn === turnGeneration.current;
      holds.push({
        messageId: item.message.id,
        message: item.message,
        endedAtRead: sameTurn ? null : read,
      });
      if (!sameTurn) needsRefresh = true;
    }
    for (const item of pendingItems) {
      if (item.mode !== "steer" || item.status === "notSent") continue;
      if (!seenPendingTurns.current.has(item.message.id)) {
        seenPendingTurns.current.set(item.message.id, turnGeneration.current);
      }
    }
    if (holds.length > 0) {
      setHeldSteers((current) => {
        const existing = new Set(current.map((entry) => entry.messageId));
        const add = holds.filter((entry) => !existing.has(entry.messageId));
        return add.length === 0 ? current : [...current, ...add];
      });
    }
    if (needsRefresh) refreshPendingSteer();
  }, [pendingItems, busy]);
  const readerDropped = isConnectionDrop(error);
  const behind = !eventsUp || (readerDropped && busy);
  const [showBehind, setShowBehind] = useState(false);
  useEffect(() => {
    if (!behind) return;
    const timer = setTimeout(() => setShowBehind(true), BEHIND_NOTE_MS);
    return () => {
      clearTimeout(timer);
      setShowBehind(false);
    };
  }, [behind]);
  const stopCounter = useRef(0);
  useLayoutEffect(() => {
    turnStore.dispatch({ type: "stream", status });
  }, [status, turnStore]);
  const unconfirmedSend = useRef(false);
  const [sendFailure, setSendFailure] = useState<string | null>(null);
  const resumeFromEvents = () => {
    if (nativePush && document.visibilityState === "hidden") return;
    if (gate.requestResume())
      void resumeStream().catch((err: unknown) =>
        console.error("Couldn't resume stream", err),
      );
  };
  const reopenForSend = () => {
    if (needsFreshConnection(turnStore.get())) reopenEvents.current?.(EVENTS_RETRY_MS);
  };
  const live = useLiveStoreOrNull();
  const onConversationEvent = useEffectEvent(
    (event: AppConversationEvent, firstState: boolean) => {
      const activeReader = gate.readerAttached;
      if (event.type === "state") {
        const sendsBefore = turnStore.get().sends.length;
        turnStore.dispatch({
          type: "server-state",
          live: event.live,
          ...(event.live ? { elapsedMs: event.elapsedMs } : {}),
          messages: displayed,
        });
        if (!event.live) {
          markStored(unstoredReplies(messages));
          endHeld();
        }
        const sendSettled = !event.live && turnStore.get().sends.length < sendsBefore;
        if (!firstState || sendSettled || unconfirmedSend.current) {
          unconfirmedSend.current = false;
          refreshTranscript();
          refreshPending();
        }
        reopenForSend();
        if (event.live && !activeReader) resumeFromEvents();
      } else if (event.type === "turn-start") {
        turnGeneration.current += 1;
        turnStore.dispatch({
          type: "turn-start",
          elapsedMs: event.elapsedMs,
          messages: displayed,
        });
        if (!activeReader) resumeFromEvents();
      } else if (event.type === "turn-end") {
        turnStore.dispatch({ type: "turn-end", messages: displayed });
        follow.endTurn();
        markStored(unstoredReplies(messages));
        endHeld();
        refreshTranscript();
        refreshPending();
        if (live !== null && live.status() !== "live") void live.refresh("conversations");
      } else if (event.type === "rewound") {
        transcriptRevision.current++;
        if (event.messageId === event.replacedBy || !editAttempts.some(attempt => attempt.id === event.replacedBy))
          setMessages((current) => rewindTranscript(current, event));
        refreshTranscript();
      } else if (event.type === "history") {
        refreshTranscript();
      } else if (event.type === "pending") {
        turnStore.dispatch({ type: "pending" });
        refreshPending();
      }
    },
  );
  const onIdle = useEffectEvent(() => refreshTranscript());
  const onSettled = useEffectEvent(() => {
    if (turnStore.get().serverLive && !gate.readerAttached) resumeFromEvents();
  });
  useEffect(
    () => gate.subscribe({ idle: onIdle, settled: onSettled }),
    [gate],
  );

  const warnUnconfirmed = useEffectEvent(() => {
    unconfirmedSend.current = true;
    setSendFailure(DELIVERY_UNCONFIRMED);
    refreshTranscript();
    refreshPending();
  });
  useLayoutEffect(() => {
    const warn = () => warnUnconfirmed();
    if (deliveryWarnings.get(conversationId) === null) warn();
    deliveryWarnings.set(conversationId, warn);
    return () => {
      if (deliveryWarnings.get(conversationId) === warn) deliveryWarnings.delete(conversationId);
    };
  }, [conversationId]);

  const sendCounter = useRef(0);
  const trackSend = async <T,>(post: Promise<T>): Promise<T> => {
    const sendId = ++sendCounter.current;
    turnStore.dispatch({ type: "send", sendId });
    try {
      const result = await post;
      turnStore.dispatch({ type: "send-accepted", sendId });
      reopenForSend();
      return result;
    } catch (err) {
      turnStore.dispatch({ type: "send-failed", sendId });
      throw err;
    }
  };
  const postChat = async (
    body: Record<string, unknown>,
    routeRolling = false,
    postedMessageId?: string,
  ) => {
    const response = await fetch("/api/app/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(routeRolling ? { rolling: true, ...body } : { conversationId, ...body }),
    });
    if (response.status !== 202) {
      const detail: unknown = await response.json().catch(() => null);
      const reason = errorDetail(detail, "") || null;
      if (response.status === 404 && (reason === "no such message" || reason === "no such user message"))
        throw new Error("That message was already replaced, so nothing was sent.");
      if (response.status === 404)
        throw new Error("This chat was deleted, so nothing was sent. Copy your text to another chat.");
      throw new Error(
        reason !== null
          ? reason
          : statusFailure("Couldn't send your message", response.status),
      );
    }
    const raw: unknown = await response.json();
    const result = parseAppChatResponse(raw);
    onSendAccepted?.();
    if ("conversationId" in result && postedMessageId !== undefined)
      onRollingAccepted?.(result.conversationId, result.rolled, postedMessageId);
    return result;
  };
  const queuedSends = useRef(new Set<string>());
  const [seek, setSeek] = useState<{ messageId: string; state: "looking" | "found" | "gone" | "failed" } | null>(null);
  const seekAttempt = useRef(0);
  const dropSeek = () => {
    seekAttempt.current++;
    setSeek(null);
  };
  const submit = async (
    message: { parts?: UIMessage["parts"]; text?: string },
    whenBusy: "steer" | "followUp" = "steer",
  ): Promise<boolean> => {
    setLiveCtx(null);
    setSendFailure(null);
    dropSeek();
    const optimistic: UIMessage = {
      id: crypto.randomUUID(),
      role: "user",
      parts: message.parts ?? [{ type: "text", text: message.text ?? "" }],
    };
    const wasBusy = busy;
    if (wasBusy) follow.jumpToEnd();
    else follow.followReply(optimistic.id);
    const optimisticPendingId = `${OPTIMISTIC_PENDING}${optimistic.id}`;
    if (wasBusy) {
      setPendingItems((current) => [
        ...current,
        {
          id: optimisticPendingId,
          mode: whenBusy,
          message: optimistic,
          createdAt: new Date(now).toISOString(),
          status: "waiting",
        },
      ]);
    } else {
      setMessages((current) => [...current, optimistic]);
    }
    try {
      const result = await trackSend(postChat({ message: optimistic, whenBusy }, rolling, optimistic.id));
      const pendingId = result.pendingId;
      if (typeof pendingId === "string") {
        setMessages((current) => current.filter((item) => item.id !== optimistic.id));
        setPendingItems((current) =>
          current.map((item) => (item.id === optimisticPendingId ? { ...item, id: pendingId } : item)),
        );
        refreshPending();
      } else if (!("conversationId" in result) || result.conversationId === conversationId) {
        markStored([optimistic.id]);
      }
      return true;
    } catch (err) {
      queuedSends.current.delete(optimistic.id);
      removedPendingIds.current.add(optimisticPendingId);
      setMessages((current) => current.filter((item) => item.id !== optimistic.id));
      setPendingItems((current) => current.filter((item) => item.id !== optimisticPendingId));
      if (isConnectionDrop(err)) {
        const warn = deliveryWarnings.get(conversationId);
        if (warn) warn();
        else deliveryWarnings.set(conversationId, null);
      } else setSendFailure(sendFailureText(err, "Couldn't send your message. Try again."));
      return false;
    }
  };
  const submitLatest = useRef(submit);
  useLayoutEffect(() => {
    submitLatest.current = submit;
  });
  const onUiAction = useCallback((text: string) => submitLatest.current({ text }), []);
  const openNoteLatest = useRef(onOpenNote);
  useLayoutEffect(() => {
    openNoteLatest.current = onOpenNote;
  });
  const openNoteStable = useCallback((id: string) => openNoteLatest.current?.(id), []);
  const rowOpenNote = onOpenNote === undefined ? undefined : openNoteStable;

  const mergeDraftRestore = (parts: UIMessage["parts"], ids: string[], messageId?: string) => {
    if (messageId !== undefined) {
      if (restoredMessageIds.current.has(messageId)) return;
      restoredMessageIds.current.add(messageId);
    }
    setDraftRestore((current) => ({
      messages: [...(current?.messages ?? []), parts],
      source: "pending-edit",
      ids: [...(current?.ids ?? []), ...ids],
      messageIds: [...(current?.messageIds ?? []), ...(messageId === undefined ? [] : [messageId])],
    }));
  };

  const returnLostEdits = async (waiting: AppPendingInput[]) => {
    const isGone = (messageId: string) => !waiting.some((item) => item.message.id === messageId);
    const mineToRestore = async () => {
      const stored = () => pendingEdits(conversationId).filter((edit) => isGone(edit.messageId));
      if (stored().length === 0) return [];
      const currentTab = await holdTab();
      if (!alive.current) return [];
      const live = await liveTabs();
      if (!alive.current) return [];
      return stored().filter((edit) => {
        if (edit.owner === undefined || edit.owner === currentTab) return true;
        return !live.has(edit.owner);
      });
    };
    const candidates = await mineToRestore();
    if (!alive.current) return;
    if (candidates.length === 0) return;
    const history = await reloadTranscript("merge");
    if (!alive.current) return;
    if (history === null) {
      setPendingReadFailed("the chat could not be read");
      return;
    }
    const currentTab = await holdTab();
    if (!alive.current) return;
    const gone = await claimLostEdits(conversationId, isGone, currentTab);
    if (!alive.current) return;
    if (gone.length === 0) return;
    const sent = gone.filter((edit) => history.some((message) => message.id === edit.messageId));
    forgetPendingEdits(conversationId, sent.map((edit) => edit.messageId));
    for (const edit of gone) if (!sent.includes(edit)) mergeDraftRestore(edit.parts, [], edit.messageId);
    setSendFailure((current) => (current === EDIT_UNCONFIRMED ? null : current));
  };

  const dequeuePending = async (item: AppPendingInput, edit: boolean) => {
    if (dequeuingPendingIds.current.has(item.id)) return;
    dequeuingPendingIds.current.add(item.id);
    try {
      const messageId = item.message.id;
      restoredMessageIds.current.delete(messageId);
      if (!edit) forgetPendingEdits(conversationId, [messageId]);
      else if (!item.id.startsWith(OPTIMISTIC_PENDING)) {
        const owner = await holdTab();
        try {
          keepPendingEdit(conversationId, {
            messageId,
            parts: item.message.parts,
            ...(owner === null ? {} : { owner }),
          });
        } catch (err) {
          console.warn("Couldn't keep a pending edit", err);
          setSendFailure("This device couldn't store the message, so it was not moved to the box.");
          return;
        }
      }
      takenPendingIds.current.add(item.id);
      try {
        const response = await fetch(
          `/api/app/conversations/${appSegment(conversationId)}/pending/${encodeURIComponent(item.id)}`,
          {
            method: "DELETE",
            headers: token === null ? {} : { authorization: `Bearer ${token}` },
          },
        );
        if (response.status === 409) {
          refreshPending();
          refreshTranscript();
          return;
        }
        if (!response.ok) {
          if (response.status < 500) forgetPendingEdits(conversationId, [messageId]);
          throw new Error(statusFailure("Couldn't update the queued message", response.status));
        }
        const raw: unknown = await response.json();
        const parts = parseDequeueParts(raw);
        removedPendingIds.current.add(item.id);
        setPendingItems((current) => current.filter((row) => row.id !== item.id));
        if (edit) mergeDraftRestore(parts, [], messageId);
        refreshPending();
      } catch (err) {
        takenPendingIds.current.delete(item.id);
        if (edit) refreshPending();
        if (edit && isConnectionDrop(err)) {
          setSendFailure(EDIT_UNCONFIRMED);
          return;
        }
        setSendFailure(err instanceof Error ? err.message : "Couldn't update the queued message. Try again.");
      }
    } finally {
      dequeuingPendingIds.current.delete(item.id);
    }
  };

  const returnPendingRow = async (id: string): Promise<void> => {
    try {
      const response = await fetch(
        `/api/app/conversations/${appSegment(conversationId)}/pending/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
          headers: token === null ? {} : { authorization: `Bearer ${token}` },
        },
      );
      if (response.status === 409) return;
      if (!response.ok) console.warn(`pending input return failed (${response.status})`);
    } catch (err) {
      console.warn("pending input return failed", err);
    }
  };

  const { stick, followQueued } = follow;
  const noteQueued = useEffectEvent((items: AppPendingInput[]) => {
    for (const { mode, status: sent, message } of items)
      if (mode === "followUp" && sent === "waiting" && !messages.some((m) => m.id === message.id))
        queuedSends.current.add(message.id);
  });
  useLayoutEffect(() => noteQueued(pendingItems), [pendingItems]);
  useLayoutEffect(() => {
    const started = messages.findLast((m) => queuedSends.current.has(m.id));
    if (started === undefined) return;
    for (const m of messages) queuedSends.current.delete(m.id);
    followQueued(started.id);
  }, [followQueued, messages]);
  useLayoutEffect(stick, [stick, messages, busy]);

  const [firstSend] = useState(seed);
  const followStarted = useRef(false);
  useEffect(() => {
    if (followAfter === undefined || followStarted.current) return;
    followStarted.current = true;
    onFollowStarted?.();
  }, [followAfter, onFollowStarted]);

  const displayed = useMemo(() => [...older.messages, ...messages], [older, messages]);
  const absorbedSteerIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of displayed) {
      if (m.role === "assistant") {
        for (const marker of replySteerMarkers(m.parts)) ids.add(marker.messageId);
      } else if (m.role === "system") {
        const unlanded = unlandedMeta(m);
        if (unlanded !== null && unlanded.reply !== null) {
          for (const marker of replySteerMarkers(unlanded.reply)) ids.add(marker.messageId);
        }
      }
    }
    return ids;
  }, [displayed]);
  const transcriptUserById = useMemo(() => {
    const map = new Map<string, UIMessage>();
    for (const m of displayed) if (m.role === "user") map.set(m.id, m);
    return map;
  }, [displayed]);
  const pendingSteerMessages = useMemo(() => {
    const map = new Map<string, UIMessage>();
    for (const item of pendingItems) {
      if (item.mode === "steer" && item.status !== "notSent") map.set(item.message.id, item.message);
    }
    return map;
  }, [pendingItems]);
  const heldByMessageId = useMemo(
    () => new Map(heldSteers.map((entry) => [entry.messageId, entry.message])),
    [heldSteers],
  );
  const suppressedTranscriptSteerIds = useMemo(() => {
    const ids = new Set(absorbedSteerIds);
    for (const entry of heldSteers) {
      if (entry.endedAtRead === null) ids.add(entry.messageId);
    }
    for (const item of pendingItems) {
      if (item.mode === "steer" && item.status !== "notSent") ids.add(item.message.id);
    }
    return ids;
  }, [absorbedSteerIds, heldSteers, pendingItems]);
  const markerIdsKey = useMemo(
    () => [...absorbedSteerIds].sort().join("\n"),
    [absorbedSteerIds],
  );
  const refreshMissingSteer = useEffectEvent(() => refreshTranscript());
  useEffect(() => {
    if (markerIdsKey === "") return;
    for (const id of markerIdsKey.split("\n")) {
      if (
        transcriptUserById.has(id) ||
        heldByMessageId.has(id) ||
        pendingSteerMessages.has(id) ||
        requestedSteerRefreshes.current.has(id)
      )
        continue;
      requestedSteerRefreshes.current.add(id);
      refreshMissingSteer();
    }
  }, [markerIdsKey, transcriptUserById, heldByMessageId, pendingSteerMessages]);
  const lastMessage = displayed.at(-1);
  const unlandedLast = lastMessage?.role === "system" ? unlandedMeta(lastMessage) : null;
  const recordedFailure = unlandedLast?.failure;
  const [turnSeen, setTurnSeen] = useState(false);
  const replying = turn.eventsLive || turn.streamStatus === "streaming";
  if (replying && !turnSeen) setTurnSeen(true);
  const turnStatus = replying
    ? "Goblin is replying."
    : !turnSeen
      ? ""
      : unlandedLast === null ? "Reply finished." : "The turn ended without a reply.";
  const placedMedia = useMemo(() => placeSentMedia(displayed), [displayed]);
  const reachMessage = async (messageId: string): Promise<boolean> => {
    if (displayed.some((m) => m.id === messageId)) return true;
    for (let tries = 0; tries < 3 && olderNow.current.cursor !== null; tries++) {
      try {
        if (await readOlder(messageId)) return true;
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
        break;
      }
    }
    const newest = await reloadTranscript("merge");
    if (newest === null) throw new Error("history failed to load");
    return newest.some((m) => m.id === messageId);
  };
  const jumpToMessage = (messageId: string) => {
    const attempt = ++seekAttempt.current;
    setSeek({ messageId, state: "looking" });
    void reachMessage(messageId).then(
      (reached) => {
        if (attempt === seekAttempt.current) setSeek({ messageId, state: reached ? "found" : "gone" });
      },
      (err: unknown) => {
        console.warn("found message read failed", err);
        if (attempt === seekAttempt.current) setSeek({ messageId, state: "failed" });
      },
    );
  };
  const takeJump = useEffectEvent((target: JumpTarget) => {
    jumpToMessage(target.messageId);
    onJumped?.(target.n);
  });
  useEffect(() => {
    if (jumpTo !== undefined) takeJump(jumpTo);
  }, [jumpTo]);
  useEffect(() => {
    if (seek?.state !== "found") return;
    const holder = [...placedMedia.byReply].find(([, calls]) =>
      [...calls.values()].some((records) => records.some((m) => m.id === seek.messageId)),
    );
    const row = messageRow(scrollRef.current, holder?.[0] ?? seek.messageId);
    if (row === null) return;
    setSeek(null);
    follow.gesture("up");
    flashRow(row, scrollRef.current);
  }, [seek, displayed, placedMedia, follow]);
  const visible = useMemo(
    () => displayed.filter((m) => !placedMedia.hidden.has(m)),
    [displayed, placedMedia],
  );
  const lastAssistantId = messages.findLast(
    (m) => m.role === "assistant" && !placedMedia.hidden.has(m),
  )?.id;
  const newest = displayed.findLast(
    (m) => m.role === "user" || (m.role === "assistant" ? !placedMedia.hidden.has(m) : unlandedMeta(m) !== null),
  );
  const retryId = busy || newest === undefined || newest.role === "user" ||
    isHandoverCard(displayed.findLast((m) => m.role === "user")?.parts ?? [])
    ? undefined
    : newest.id;
  const liveReplyId = busy && replyStarted(displayed, turn.settledTailId ?? undefined)
    ? lastAssistantId
    : undefined;
  const idleWithReply =
    !turn.eventsLive && turn.sends.length === 0 && displayed.at(-1)?.role === "assistant";
  useEffect(() => {
    if (idleWithReply) follow.endTurn();
  }, [idleWithReply, follow]);
  const viewMarks = useMemo(
    () =>
      marks
        .map((mark) => ({
          ...mark,
          afterIndex: mark.afterIndex - older.start,
          firstKeptIndex: mark.firstKeptIndex - older.start,
        }))
        .filter((mark) => mark.afterIndex >= -1),
    [marks, older.start],
  );
  // Fold marks interleave by display index — the pill sits where the
  // fold ran, after the last message that existed then; afterIndex -1
  // is a fold older than every message, rendered at the top. The
  // newest pointer is the live boundary the model's context currently
  // starts from. Two folds can land on one index, so each slot holds
  // a list.
  const timeByMessage = timeMarks(visible);
  const marksByIndex = new Map<number, AppCompactionMark[]>();
  const topMarks: AppCompactionMark[] = [];
  for (const mark of viewMarks) {
    if (mark.afterIndex < 0) {
      topMarks.push(mark);
      continue;
    }
    const list = marksByIndex.get(mark.afterIndex) ?? [];
    list.push(mark);
    marksByIndex.set(mark.afterIndex, list);
  }
  const liveMark = viewMarks[viewMarks.length - 1];

  const retry = () => {
    setLiveCtx(null);
    setSendFailure(null);
    const lastUser = messages.findLast((item) => item.role === "user");
    if (lastUser === undefined) return;
    follow.followReply(lastUser.id);
    setMessages(messages.slice(0, messages.indexOf(lastUser) + 1));
    void trackSend(postChat({ retry: true })).catch((err: unknown) => {
      refreshTranscript();
      setSendFailure(sendFailureText(err, "retry failed"));
    });
  };

  const beginEdit = (m: UIMessage) => {
    if (busy) return;
    const editable = m.parts.filter(
      (part) =>
        part.type === "text" ||
        part.type === "data-attachment" ||
        part.type === "data-note" ||
        part.type === "data-skill",
    );
    setEditing({
      id: m.id,
      draft: draftFromMessages([editable]),
      kept: m.parts.filter((part) =>
        part.type !== "data-chat-note-notices" &&
        part.type !== "data-ask-dismissals" &&
        part.type !== HANDOVER_OPERATOR_PART &&
        part.type !== HANDOVER_WORK_PART &&
        !editable.includes(part)
      ),
    });
  };
  const cancelEdit = () => setEditing(null);
  const settleEditAttempts = useEffectEvent(() => {
    const landed = editAttempts.findLast((attempt) => messages.some((m) => m.id === attempt.id));
    if (landed !== undefined) {
      setEditAttempts([]);
      setSendFailure(null);
      setMessages((current) => current.filter((m) => !landed.replaces.has(m.id)));
      if (editing !== null && landed.replaces.has(editing.id))
        setEditing(sameDraft(editing.draft, landed.draft) ? null : { ...editing, id: landed.id });
      refreshTranscript();
      return;
    }
    if (editing === null || displayed.some((m) => m.id === editing.id)) return;
    setEditAttempts([]);
    setEditing(null);
    mergeDraftRestore(draftToParts(editing.draft), []);
  });
  useEffect(() => {
    if (editAttempts.length > 0) settleEditAttempts();
  }, [messages, editAttempts]);
  const saveEdit = async (m: UIMessage) => {
    if (busy || editing === null || editing.id !== m.id) return;
    const index = messages.findIndex((x) => x.id === m.id);
    if (index === -1) return;
    if (uploadState(editing.draft) !== "ready") return;
    if (isEmptyDraft(editing.draft) && editing.kept.length === 0) return;
    const parts = [...draftToParts(editing.draft), ...editing.kept];
    const tail = messages.slice(index + 1).filter((row) =>
      !isHandoverCard(row.parts) && !row.parts.some((part) => part.type === HANDOVER_STOP_PART)
    ).length;
    // A rewind is destructive by design. Say so when it is about to
    // drop real messages; the branch action is the way to keep them.
    if (
      tail > 0 &&
      !(await confirm.ask({
        message: `Editing this message drops the ${tail} message${tail === 1 ? "" : "s"} after it. Branch first if you want to keep them.`,
        confirmLabel: "Edit anyway",
        danger: true,
      }))
    ) {
      return;
    }
    editBackup.current = messages;
    setEditing(null);
    setLiveCtx(null);
    setSendFailure(null);
    setMessages(messages.slice(0, index));
    const optimistic: UIMessage = {
      id: crypto.randomUUID(),
      role: "user",
      parts,
    };
    follow.followReply(optimistic.id);
    setMessages([...messages.slice(0, index), optimistic]);
    transcriptRevision.current++;
    void trackSend(postChat({ message: optimistic, editMessageId: m.id })).then(
      () => {
        markStored([optimistic.id]);
        setEditAttempts([]);
      },
      (err: unknown) => {
        editBackup.current = null;
        setMessages(messages);
        setEditing(editing);
        setEditAttempts((attempts) => [
          ...attempts,
          {
            id: optimistic.id,
            draft: editing.draft,
            replaces: new Set(messages.slice(index).map((row) => row.id)),
          },
        ]);
        void reloadTranscript("replace");
        setSendFailure(sendFailureText(err, "Couldn't save your edit. Try again."));
      },
    );
  };
  const branch = (m: UIMessage) => {
    if (busy || branchPending !== null) return;
    setBranchPending(m.id);
    setBranchErrors((errors) => {
      const next = { ...errors };
      delete next[m.id];
      return next;
    });
    branchConversation(token, conversationId, m.id)
      .then(
        (created) => onBranched?.(created.id),
        (err: unknown) =>
          setBranchErrors((errors) => ({
            ...errors,
            [m.id]: err instanceof Error ? err.message : "branch failed",
          })),
      )
      .finally(() => setBranchPending(null));
  };

  const waitingItems = pendingItems.filter((item) => item.status !== "notSent");
  const waitingFollowUps = waitingItems.filter((item) => item.mode === "followUp");
  const waitingSteers = waitingItems.filter((item) => item.mode === "steer");
  const notSentItems = pendingItems.filter((item) => item.status === "notSent");
  const pendingRow = (item: AppPendingInput) => (
    <div className="pending-input" key={item.id}>
      <button
        type="button"
        className="pending-input-edit"
        aria-label={
          item.status === "notSent"
            ? "Edit not sent message"
            : `Edit ${item.mode === "followUp" ? "queued" : "steer"} input`
        }
        onClick={() => void dequeuePending(item, true)}
      >
        {item.status === "notSent" ? null : (
          <span className="pending-input-mode">
            {item.mode === "followUp" ? "Queued" : "Steer"}
          </span>
        )}
        <span>{messageText(item.message)}</span>
      </button>
      <button
        type="button"
        className="pending-input-remove"
        aria-label={
          item.status === "notSent" ? "Remove not sent message" : "Remove pending input"
        }
        onClick={() => void dequeuePending(item, false)}
      >
        ×
      </button>
    </div>
  );

  const renderSteerBubble = (
    message: UIMessage,
    options: {
      showLabel: boolean;
      waiting: boolean;
      actions?: ReactNode;
      outlineAnchor: boolean;
      className?: string;
    },
  ): ReactNode => {
    const transcriptIndex = displayed.findIndex((row) => row.id === message.id);
    const fromTranscript = transcriptIndex >= 0;
    const canEdit = fromTranscript ? transcriptIndex >= older.messages.length : true;
    return (
      <SteerBubble
        message={message}
        token={token}
        conversationId={conversationId}
        busy={busy}
        editing={editing}
        showLabel={options.showLabel}
        waiting={options.waiting}
        actions={options.actions}
        outlineAnchor={options.outlineAnchor}
        onOpenNote={rowOpenNote}
        onDraftChange={(draft) =>
          setEditing((current) =>
            current !== null && current.id === message.id ? { ...current, draft } : current,
          )
        }
        onSave={() => void saveEdit(message)}
        onCancel={cancelEdit}
        onEdit={options.waiting ? undefined : canEdit ? () => beginEdit(message) : undefined}
        className={options.className}
      />
    );
  };
  const resolveSteerMessage = (messageId: string): UIMessage | null =>
    transcriptUserById.get(messageId) ??
    heldByMessageId.get(messageId) ??
    pendingSteerMessages.get(messageId) ??
    null;
  const waitingSteerBubbles: {
    key: string;
    message: UIMessage;
    item: AppPendingInput | null;
  }[] = [
    ...heldSteers
      .filter(
        (entry) =>
          (entry.endedAtRead === null || !transcriptUserById.has(entry.messageId)) &&
          !absorbedSteerIds.has(entry.messageId) &&
          !pendingSteerMessages.has(entry.messageId),
      )
      .map((entry) => ({
        key: `held-${entry.messageId}`,
        message: entry.message,
        item: null,
      })),
    ...waitingSteers
      .filter((item) => !absorbedSteerIds.has(item.message.id))
      .map((item) => ({ key: item.id, message: item.message, item })),
  ];
  const waitingSteersShown = waitingSteerBubbles.length > 0;
  const isPlaceholderRow = (row: UIMessage): boolean =>
    busy &&
    row.role === "assistant" &&
    row.id === lastAssistantId &&
    row.id !== turn.settledTailId &&
    row.parts.every((part) => part.type === "step-start");
  const isDrawnRow = (row: UIMessage): boolean =>
    !placedMedia.hidden.has(row) &&
    !isPlaceholderRow(row) &&
    !(row.role === "user" && suppressedTranscriptSteerIds.has(row.id));
  const drawnNeighbor = (from: number, step: 1 | -1): UIMessage | undefined => {
    for (let j = from; j >= 0 && j < displayed.length; j += step) {
      const row = displayed[j];
      if (row !== undefined && isDrawnRow(row)) return row;
    }
    return undefined;
  };

  return (
    <DocViewerProvider token={token} conversationId={conversationId}>
      <div className="chat">
        {header}
        {/* The outline is a hover rail — a pointer affordance, so it does
				    not exist in a phone DOM at all. */}
        {phone ? null : (
          <Outline messages={visible} scrollRef={scrollRef} onGesture={follow.gesture} />
        )}
        <div className="transcript" ref={scrollRef}>
          <div className="transcript-inner" ref={contentRef}>
            {displayed.length === 0 && <p className="empty">Say something.</p>}
            {older.cursor !== null && (
              <button
                type="button"
                className="load-older"
                onClick={loadOlder}
                disabled={olderLoading}
              >
                {olderLoading ? "Loading…" : "Load older"}
              </button>
            )}
            {olderError !== null && (
              <div className="error" role="alert">
                Older messages failed to load: {olderError}
              </div>
            )}
            {topMarks.map((mark, i) => (
              <FoldMark
                key={`top-${i}`}
                mark={mark}
                live={mark === liveMark}
                keptStart={foldStartExcerpt(mark, displayed)}
              />
            ))}
            {displayed.map((m, i) => {
              let el: ReactNode = null;
              const reminders = firedReminders(m);
              const placeholder = isPlaceholderRow(m);
              if (placedMedia.hidden.has(m) || placeholder) {
                if (!marksByIndex.has(i)) return null;
              } else if (isHandoverCard(m.parts) || m.parts.some((part) => part.type === HANDOVER_STOP_PART)) {
                el = (
                  <div data-outline-anchor={m.role === "user" ? m.id : undefined} data-message-id={m.id}>
                    <HandoverCard parts={m.parts} token={token} />
                  </div>
                );
              } else if (reminders !== null) {
                el = (
                  <div className="msg system notice" data-message-id={m.id}>
                    <MessageParts
                      parts={[{ type: "text", text: reminders.map((reason) => `Reminder: ${reason}`).join("\n\n") }]}
                      token={token}
                      conversationId={conversationId}
                      onOpenNote={rowOpenNote}
                    />
                  </div>
                );
              } else if (m.role === "user") {
                if (!suppressedTranscriptSteerIds.has(m.id)) {
                  const prevRow = drawnNeighbor(i - 1, -1);
                  const nextRow = drawnNeighbor(i + 1, 1);
                  const prevUser = prevRow?.role === "user" && firedReminders(prevRow) === null;
                  const nextUser = nextRow?.role === "user" && firedReminders(nextRow) === null;
                  el = (
                    <UserRow
                      message={m}
                      token={token}
                      conversationId={conversationId}
                      busy={busy}
                      editing={editing}
                      prevUser={prevUser}
                      nextUser={nextUser}
                      onOpenNote={rowOpenNote}
                      onDraftChange={(draft) =>
                        setEditing((current) =>
                          current !== null && current.id === m.id
                            ? { ...current, draft }
                            : current,
                        )
                      }
                      onSave={() => void saveEdit(m)}
                      onCancel={cancelEdit}
                      onEdit={i >= older.messages.length ? () => beginEdit(m) : undefined}
                    />
                  );
                }
              } else if (m.role === "system") {
                const unlanded = unlandedMeta(m);
                if (unlanded === null) {
                  const speaks = m.parts.some((part) => part.type === "text" && part.text.trim() !== "");
                  el = (
                    <div
                      data-message-id={m.id}
                      className={
                        isBotReport(m)
                          ? "msg system report"
                          : speaks
                            ? "msg system notice"
                            : "msg system"
                      }
                    >
                      <MessageParts
                        parts={m.parts}
                        token={token}
                        conversationId={conversationId}
                        messages={hasUiPart(m.parts) ? displayed : undefined}
                        onOpenNote={rowOpenNote}
                      />
                    </div>
                  );
                } else {
                  // The one record of a turn that ended without a
                  // reply: the streamed reply renders as the card the
                  // operator watched, the model-facing text stays a
                  // foldable note, and there is nothing to act on.
                  const retryRow = m.id === retryId && (
                    <div className="msg-actions record-actions">
                      <button type="button" onClick={retry} aria-label="Retry">
                        ↻ Retry
                      </button>
                    </div>
                  );
                  const cut = unlanded.kind === "interrupted";
                  const label =
                    unlanded.kind === "aborted"
                      ? "Stopped"
                      : unlanded.kind === "failed"
                        ? "Failed"
                        : "Interrupted";
                  const note = (
                    <>
                      {unlanded.failure && (
                        <div className="turn-failure">{unlanded.failure}</div>
                      )}
                      {m.parts.length > 0 && (
                        <details className="unlanded-note">
                          <summary>
                            {unlanded.reply !== null || cut
                              ? "What the next turn is told"
                              : `Turn ${label.toLowerCase()} — record`}
                          </summary>
                          <MessageParts
                            parts={m.parts}
                            token={token}
                            conversationId={conversationId}
                            messages={hasUiPart(m.parts) ? displayed : undefined}
                            onOpenNote={rowOpenNote}
                          />
                        </details>
                      )}
                    </>
                  );
                  if (unlanded.reply !== null || cut) {
                    const at = messageCreatedAt(m);
                    const replyView = unlanded.reply === null ? null : splitReply(unlanded.reply);
                    el = (
                      <div className="msg assistant unlanded" data-message-id={m.id}>
                        {replyView?.segments.map((segment, index) => {
                          const drawn = segmentDraws(segment);
                          const marker =
                            index < replyView.markers.length ? replyView.markers[index] : undefined;
                          const markerMessage =
                            marker === undefined ? null : resolveSteerMessage(marker.messageId);
                          return (
                            <Fragment key={`unlanded-${index}`}>
                              <MessageParts
                                parts={segment}
                                bubbles
                                sentMedia={placedMedia.byReply.get(m.id)}
                                token={token}
                                conversationId={conversationId}
                                messages={hasUiPart(segment) ? displayed : undefined}
                                onOpenNote={rowOpenNote}
                                ended
                              />
                              {marker !== undefined &&
                                markerMessage !== null &&
                                renderSteerBubble(markerMessage, {
                                  showLabel: index === 0 || drawn,
                                  waiting: false,
                                  outlineAnchor: true,
                                })}
                            </Fragment>
                          );
                        })}
                        <div className="msg-meta">
                          {label}
                          {cut && " · Goblin restarted before it finished"}
                          {at !== null && (
                            <>
                              {" · "}
                              <Age at={at} />
                            </>
                          )}
                        </div>
                        {note}
                        {retryRow}
                      </div>
                    );
                  } else {
                    el = (
                      <div className="msg system" data-message-id={m.id}>
                        {note}
                        {retryRow}
                      </div>
                    );
                  }
                }
              } else {
                const meta = turnMeta(m);
                const hasTools = m.parts.some(
                  (p) => isToolUIPart(p) && getToolName(p) !== "ui",
                );
                const replyView = splitReply(m.parts);
                const liveHere =
                  m.id === liveReplyId ||
                  (busy && status === "streaming" && m.id === lastAssistantId);
                const replyCreatedAt = messageCreatedAt(m);
                let header: ReactNode = null;
                if (m.id === liveReplyId) {
                  header = <WorkHeader startedAt={turn.workStartedAt} />;
                } else if (hasTools && meta !== null) {
                  header = <WorkHeader durationMs={meta.durationMs} />;
                } else if (hasTools && turn.finishedWork?.id === m.id) {
                  header = <WorkHeader durationMs={turn.finishedWork.durationMs} />;
                }
                el = (
                  <div
                    className={
                      status === "streaming" && m.id === lastAssistantId
                        ? "msg assistant streaming"
                        : "msg assistant"
                    }
                    data-message-id={m.id}
                  >
                    {header}
                    {replyView.segments.map((segment, index) => {
                      const drawn = segmentDraws(segment);
                      const preceding =
                        index > 0 ? replyView.markers[index - 1] : undefined;
                      const following =
                        index < replyView.markers.length ? replyView.markers[index] : undefined;
                      const continuedMs =
                        preceding === undefined || liveHere || !hasTools || !drawn
                          ? null
                          : continuedDurationMs(
                              preceding.at,
                              following !== undefined ? following.at : replyCreatedAt,
                            );
                      const markerMessage =
                        following === undefined ? null : resolveSteerMessage(following.messageId);
                      const isLast = index === replyView.segments.length - 1;
                      return (
                        <Fragment key={`reply-${index}`}>
                          {continuedMs !== null && (
                            <WorkHeader continued durationMs={continuedMs} />
                          )}
                          <MessageParts
                            parts={segment}
                            bubbles
                            sentMedia={placedMedia.byReply.get(m.id)}
                            token={token}
                            conversationId={conversationId}
                            busy={hasActionPart(segment) && busy}
                            working={m.id === liveReplyId && isLast}
                            streaming={
                              status === "streaming" &&
                              m.id === lastAssistantId &&
                              isLast
                            }
                            messages={hasUiPart(segment) ? displayed : undefined}
                            onOpenNote={rowOpenNote}
                            onAction={onUiAction}
                          />
                          {following !== undefined &&
                            markerMessage !== null &&
                            renderSteerBubble(markerMessage, {
                              showLabel: index === 0 || drawn,
                              waiting: false,
                              outlineAnchor: true,
                            })}
                        </Fragment>
                      );
                    })}
                    {!(waitingSteersShown && m.id === liveReplyId) && (
                      <div className="msg-foot">
                        <ActionBar
                          message={m}
                          busy={busy}
                          onRetry={m.id === retryId ? retry : null}
                          token={token}
                          rateable={rateableIds.has(m.id)}
                          rating={ratings[m.id]?.rating ?? null}
                          ratingPending={ratingPending === m.id}
                          ratingError={ratingErrors[m.id] ?? null}
                          onRate={(vote) => rate(m.id, vote)}
                          onBranch={() => branch(m)}
                          branchPending={branchPending === m.id}
                          branchError={branchErrors[m.id] ?? null}
                        />
                        {meta !== null && <MetaLine meta={meta} />}
                      </div>
                    )}
                  </div>
                );
              }
              const marksAt = marksByIndex.get(i);
              const time = el === null ? undefined : timeByMessage.get(m.id);
              return (
                <Fragment key={m.id}>
                  {time !== undefined && <div className="time-mark">{time}</div>}
                  {el}
                  {marksAt?.map((mark, j) => (
                    <FoldMark
                      key={`${mark.boundarySeq}-${mark.createdAt}-${j}`}
                      mark={mark}
                      live={mark === liveMark}
                      keptStart={foldStartExcerpt(mark, displayed)}
                    />
                  ))}
                </Fragment>
              );
            })}
            {busy && !replyStarted(displayed, turn.settledTailId ?? undefined) && (
              <div className="msg assistant pending">
                <WorkHeader startedAt={turn.workStartedAt} />
                <details className="worked live">
                  <summary><LiveWork /></summary>
                </details>
                {!waitingSteersShown && (
                  <div className="msg-actions pending-actions" aria-hidden="true">
                    <button tabIndex={-1}>Copy</button>
                  </div>
                )}
              </div>
            )}
            {waitingSteerBubbles.map((entry, index) => {
              const item = entry.item;
              return (
                <Fragment key={entry.key}>
                  {renderSteerBubble(entry.message, {
                    showLabel: index === 0,
                    waiting: true,
                    actions:
                      item === null ? null : (
                        <PendingSteerActions
                          onEdit={() => void dequeuePending(item, true)}
                          onRemove={() => void dequeuePending(item, false)}
                        />
                      ),
                    outlineAnchor: transcriptUserById.has(entry.message.id),
                    className: item === null ? "waiting-steer held" : "waiting-steer",
                  })}
                </Fragment>
              );
            })}
            {pendingReadFailed !== null && !deleted && (
              <LoadFailed what="your queued messages" reason={pendingReadFailed} onRetry={refreshPending} />
            )}
            {waitingFollowUps.length > 0 && (
              <section className="pending-inputs" aria-label="Pending input">
                <h3>Pending input</h3>
                {waitingFollowUps.map(pendingRow)}
              </section>
            )}
            {notSentItems.length > 0 && (
              <section className="pending-inputs" aria-label="Not sent">
                <h3>Not sent</h3>
                {notSentItems.map(pendingRow)}
              </section>
            )}
          {error !== undefined && !readerDropped && recordedFailure !== error.message.slice(0, 400) && (
            <div className="error" role="alert">{error.message}</div>
          )}
          {(sendFailure !== null || firstSendUnconfirmed) && (
            <div className="error" role="alert">{sendFailure ?? DELIVERY_UNCONFIRMED}</div>
          )}
          </div>
          {follow.below && (
            <div className="jump-latest-slot">
              <button
                type="button"
                className={busy ? "jump-latest live" : "jump-latest"}
                aria-label="Jump to latest"
                onClick={follow.jumpToEnd}
              >
                ↓
              </button>
            </div>
          )}
        </div>
        <span className="sr-only turn-status" role="status">{turnStatus}</span>
        <QuoteFab
          root={scrollRef}
          onQuote={(text, speaker, messageId) =>
            setQuote((q) => ({ text, speaker, messageId, n: q.n + 1 }))
          }
        />
        {deleted && (
          <p className="chat-behind" role="status">
            This chat was deleted. Copy your text to another chat.
          </p>
        )}
        {showBehind && !deleted && (
          <p className="chat-behind" role="status">
            Reconnecting. This chat may be behind.
          </p>
        )}
        {readFailures > 1 && !behind && !deleted && (
          <p className="chat-behind" role="status">
            Couldn't load the latest messages. This chat may be out of date.{" "}
            <button type="button" onClick={refreshTranscript}>
              Try again
            </button>
          </p>
        )}
        {seek !== null && seek.state !== "found" && (
          <p className="chat-behind found-note" role="status">
            {seek.state === "looking" ? (
              "Finding that message…"
            ) : seek.state === "gone" ? (
              "That message is no longer in this chat."
            ) : (
              <>
                Couldn't load that message.{" "}
                <button type="button" onClick={() => jumpToMessage(seek.messageId)}>
                  Try again
                </button>
              </>
            )}
          </p>
        )}
        {turn.stopError !== null && (
          <div className="error" role="alert">
            Stop request failed — the turn keeps running server-side:{" "}
            {turn.stopError}
          </div>
        )}
        <Composer
          place={place}
          token={token}
          conversationId={conversationId}
          shared={shared}
          onSharedApplied={onSharedApplied}
          draftScope={conversationId}
          busy={busy}
          liveCtx={liveCtx}
          messages={displayed}
          onOpenNote={rowOpenNote}
          notes={notePins ? { kind: "chat", conversationId, rolling } : undefined}
          onGoToQuote={(messageId) => {
            const source = messageRow(scrollRef.current, messageId);
            if (source === null) return false;
            flashRow(source, scrollRef.current);
            follow.gesture("up");
            return true;
          }}
          quote={quote}
          seed={seed}
          onSeeded={onSeeded}
          draftRestore={draftRestore}
          onDraftRestored={() => {
            const ids = draftRestore?.ids ?? [];
            const messageIds = draftRestore?.messageIds ?? [];
            setDraftRestore(null);
            if (ids.length === 0 && messageIds.length === 0) return;
            setTimeout(() => {
              forgetPendingEdits(conversationId, messageIds);
              if (ids.length === 0) return;
              for (const id of ids) removedPendingIds.current.add(id);
              void Promise.allSettled(ids.map((id) => returnPendingRow(id))).then(() => {
                if (alive.current) refreshPending();
              });
            }, 0);
          }}
          stealFocus
          onCompacted={refreshTranscript}
          onRoll={onRoll}
          focusSignal={focusSignal ?? 0}
          rollDisabled={displayed.length === 0 || rollDisabled === true}
          onSend={(parts, whenBusy) => {
            if (parts !== firstSend) askNotifyPermission();
            return submit({ parts }, whenBusy);
          }}
          onStop={() => {
            const stopId = ++stopCounter.current;
            turnStore.dispatch({ type: "stop-sent", stopId });
            // The stop route settles the turn before responding — the
            // unlanded record is in history by then, so one refresh
            // swaps the local partial for the durable record.
            void stopConversation(token, conversationId)
              .then((result) => {
                turnStore.dispatch({ type: "stop-ok", stopId });
                if (!alive.current) return;
                refreshTranscript();
                const returned = result.notSent.filter(
                  (entry) => !takenPendingIds.current.has(entry.id),
                );
                if (returned.length === 0) return;
                for (const entry of returned)
                  mergeDraftRestore(
                    entry.message.parts,
                    [entry.id],
                    entry.message.id,
                  );
              })
              .catch((err: unknown) => {
                if (alive.current) refreshPending();
                turnStore.dispatch({
                  type: "stop-failed",
                  stopId,
                  message: err instanceof Error ? err.message : "request failed",
                });
              });
            void stop();
          }}
        />
        {confirm.view}
      </div>
    </DocViewerProvider>
  );
}

