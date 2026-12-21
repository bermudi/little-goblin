import { useSyncExternalStore } from "react";
import { getToolName, isToolUIPart } from 'ai';
import type { ChatStatus, UIMessage } from 'ai';
import { placeSentMedia } from "./sentMedia.ts";

export type StreamStatus = ChatStatus;

interface PendingSend {
  id: number;
  syncedOn: number | null;
  acceptedOn: number | null;
}

export interface TurnView {
  streamStatus: StreamStatus;
  eventsLive: boolean;
  connection: number;
  syncedConnection: number | null;
  sends: readonly PendingSend[];
  serverLive: boolean;
  busyEpoch: number;
  stopsInFlight: Readonly<Record<number, number>>;
  stopError: string | null;
  workStartKnown: boolean;
  workStartedAt: number;
  settledTailId: string | null;
  finishedWork: { id: string; durationMs: number } | null;
}

export type TurnEvent =
  | { type: "stream"; status: StreamStatus }
  | { type: "connect" }
  | { type: "send"; sendId: number }
  | { type: "send-accepted"; sendId: number }
  | { type: "send-failed"; sendId: number }
  | { type: "server-state"; live: boolean; elapsedMs?: number; messages: readonly UIMessage[] }
  | { type: "turn-start"; elapsedMs?: number; messages: readonly UIMessage[] }
  | { type: "turn-end"; messages: readonly UIMessage[] }
  | { type: "pending" }
  | { type: "stop-sent"; stopId: number }
  | { type: "stop-ok"; stopId: number }
  | { type: "stop-failed"; stopId: number; message: string };

export interface TurnStore {
  get: () => TurnView;
  dispatch(e: TurnEvent, now?: number): void;
  subscribe: (fn: () => void) => () => void;
}

export function initialTurnView(now: number): TurnView {
  return {
    streamStatus: "ready",
    eventsLive: false,
    connection: 0,
    syncedConnection: null,
    sends: [],
    serverLive: false,
    busyEpoch: 0,
    stopsInFlight: {},
    stopError: null,
    workStartKnown: false,
    workStartedAt: now,
    settledTailId: null,
    finishedWork: null,
  };
}

export function isBusy(view: TurnView): boolean {
  return (
    view.eventsLive ||
    view.sends.length > 0 ||
    view.streamStatus === "submitted" ||
    view.streamStatus === "streaming"
  );
}

export function needsFreshConnection(view: TurnView): boolean {
  return (
    view.syncedConnection === view.connection &&
    view.sends.some(
      (send) => send.acceptedOn === view.connection && send.syncedOn !== view.connection,
    )
  );
}

export function replyStarted(
  messages: readonly UIMessage[],
  settledTailId?: string,
): boolean {
  const hidden = placeSentMedia(messages).hidden;
  const visible = messages.filter((message) => !hidden.has(message));
  const lastUser = visible.findLastIndex((message) => message.role === "user");
  const lastAssistant = visible.findLastIndex((message) => message.role === "assistant");
  if (lastAssistant < lastUser || lastAssistant < 0) return false;
  const last = visible[lastAssistant];
  return last?.role === "assistant" && last.id !== settledTailId &&
    last.parts.some((p) => p.type !== "step-start");
}

function rememberedFinishedWork(
  view: TurnView,
  messages: readonly UIMessage[],
  now: number,
): TurnView["finishedWork"] | undefined {
  if (!replyStarted(messages, view.settledTailId ?? undefined)) return undefined;
  const hidden = placeSentMedia(messages).hidden;
  const reply = messages.findLast(
    (message) => message.role === "assistant" && !hidden.has(message),
  );
  if (reply?.parts.some((part) => isToolUIPart(part) && getToolName(part) !== "ui")) {
    return { id: reply.id, durationMs: Math.max(0, now - view.workStartedAt) };
  }
  return undefined;
}

export function reduceTurn(view: TurnView, event: TurnEvent, now: number): TurnView {
  const wasBusy = isBusy(view);
  const next: TurnView = { ...view };
  switch (event.type) {
    case "stream": {
      next.streamStatus = event.status;
      break;
    }
    case "connect": {
      next.connection += 1;
      break;
    }
    case "send": {
      next.settledTailId = null;
      if (!wasBusy) {
        next.workStartKnown = true;
        next.workStartedAt = now;
        next.finishedWork = null;
      }
      next.sends = [
        ...view.sends,
        { id: event.sendId, syncedOn: view.syncedConnection, acceptedOn: null },
      ];
      break;
    }
    case "send-accepted": {
      next.sends = view.sends.map((send) =>
        send.id === event.sendId ? { ...send, acceptedOn: view.connection } : send,
      );
      break;
    }
    case "send-failed": {
      next.sends = view.sends.filter((send) => send.id !== event.sendId);
      break;
    }
    case "server-state": {
      if (event.live) {
        next.workStartKnown = true;
        next.workStartedAt = now - (event.elapsedMs ?? 0);
      } else if (view.serverLive) {
        const remembered = rememberedFinishedWork(view, event.messages, now);
        if (remembered !== undefined) next.finishedWork = remembered;
      }
      next.serverLive = event.live;
      next.eventsLive = event.live;
      next.syncedConnection = view.connection;
      next.sends = event.live
        ? []
        : view.sends.filter(
            (send) => send.acceptedOn === null || send.acceptedOn >= view.connection,
          );
      break;
    }
    case "turn-start": {
      next.workStartKnown = true;
      next.finishedWork = null;
      next.workStartedAt = now - (event.elapsedMs ?? 0);
      const tail = event.messages.at(-1);
      if (tail?.role === "assistant") next.settledTailId = tail.id;
      next.serverLive = true;
      next.eventsLive = true;
      next.sends = [];
      break;
    }
    case "turn-end": {
      next.busyEpoch += 1;
      next.stopError = null;
      const remembered = rememberedFinishedWork(view, event.messages, now);
      if (remembered !== undefined) next.finishedWork = remembered;
      next.settledTailId = null;
      next.serverLive = false;
      next.eventsLive = false;
      next.sends = [];
      break;
    }
    case "pending": {
      next.sends = [];
      break;
    }
    case "stop-sent": {
      next.stopError = null;
      next.stopsInFlight = { ...view.stopsInFlight, [event.stopId]: view.busyEpoch };
      break;
    }
    case "stop-ok": {
      const recorded = view.stopsInFlight[event.stopId];
      if (recorded !== undefined) {
        const rest = { ...view.stopsInFlight };
        delete rest[event.stopId];
        next.stopsInFlight = rest;
        if (recorded === view.busyEpoch) {
          next.busyEpoch += 1;
          next.stopError = null;
        }
      }
      break;
    }
    case "stop-failed": {
      const recorded = view.stopsInFlight[event.stopId];
      if (recorded !== undefined) {
        const rest = { ...view.stopsInFlight };
        delete rest[event.stopId];
        next.stopsInFlight = rest;
        if (recorded === view.busyEpoch) next.stopError = event.message;
      }
      break;
    }
  }
  const nowBusy = isBusy(next);
  if (nowBusy === wasBusy) return next;
  if (nowBusy || Object.keys(next.stopsInFlight).length === 0) {
    next.busyEpoch += 1;
    next.stopError = null;
  }
  if (!nowBusy) {
    next.workStartKnown = false;
  } else if (!next.workStartKnown) {
    next.workStartKnown = true;
    next.workStartedAt = now;
  }
  return next;
}

export function createTurnStore(now = Date.now()): TurnStore {
  let view = initialTurnView(now);
  const listeners = new Set<() => void>();
  return {
    get: () => view,
    dispatch: (e, now = Date.now()) => {
      view = reduceTurn(view, e, now);
      for (const listener of listeners) listener();
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

export function useTurnView(store: TurnStore): TurnView {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
