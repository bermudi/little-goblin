import { describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import {
  initialTurnView,
  isBusy,
  reduceTurn,
  replyStarted,
  type TurnEvent,
  type TurnView,
} from "./turnView.ts";

const toolPart = {
  type: "tool-lookup",
  toolCallId: "t1",
  state: "output-available",
  input: { q: "x" },
  output: { ok: true },
} as unknown as UIMessage["parts"][number];

function replay(events: readonly TurnEvent[]): TurnView {
  return events.reduce<TurnView>(
    (view, event) => reduceTurn(view, event),
    initialTurnView(0),
  );
}

function message(id: string, role: UIMessage["role"], parts: unknown[]): UIMessage {
  return { id, role, parts } as unknown as UIMessage;
}

describe("replyStarted (issue #415)", () => {
  const msg = (role: UIMessage["role"], parts: unknown[]) =>
    ({ id: role, role, parts }) as unknown as UIMessage;

  test("the waiting row stays until the reply has something to show", () => {
    expect(replyStarted([])).toBe(false);
    expect(replyStarted([msg("user", [{ type: "text", text: "hi" }])])).toBe(false);
    expect(replyStarted([msg("user", []), msg("assistant", [])])).toBe(false);
    expect(
      replyStarted([msg("user", []), msg("assistant", [{ type: "step-start" }])]),
    ).toBe(false);
  });

  test("a reply with content is the one card — no waiting row under it", () => {
    expect(
      replyStarted([
        msg("user", []),
        msg("assistant", [{ type: "step-start" }, { type: "text", text: "on it" }]),
      ]),
    ).toBe(true);
  });

  test("a previous settled assistant does not count as the remote turn reply", () => {
    const settled = msg("assistant", [{ type: "text", text: "finished" }]);
    const user = msg("user", []);
    expect(replyStarted([user, settled])).toBe(true);
    expect(replyStarted([user, settled], settled.id)).toBe(false);
    expect(
      replyStarted([user, settled, { ...settled, id: "a2", parts: [] }], settled.id),
    ).toBe(false);
    expect(
      replyStarted([
        user,
        settled,
        { ...settled, id: "a2", parts: [{ type: "text", text: "new" }] },
      ], settled.id),
    ).toBe(true);
  });

  test("sent media hoisted from the tail does not hide a live reply", () => {
    const user = { id: "u", role: "user", parts: [{ type: "text", text: "send" }] } as UIMessage;
    const reply = { id: "a", role: "assistant", parts: [toolPart] } as UIMessage;
    const media = {
      id: "m", role: "assistant",
      metadata: { sentMedia: { replyId: "a", toolCallId: "t1" } },
      parts: [{ type: "text", text: "file" }],
    } as UIMessage;
    expect(replyStarted([user, reply, media], reply.id)).toBe(false);
    expect(replyStarted([user, reply, media])).toBe(true);
  });
});

describe("reduceTurn stop rules", () => {
  test("a stop that fails while busy sets the alert", () => {
    const view = replay([
      { type: "send", now: 100 },
      { type: "stop-sent", stopId: 1, now: 200 },
      { type: "stop-failed", stopId: 1, message: "boom", now: 300 },
    ]);
    expect(view.stopError).toBe("boom");
    expect(view.stopsInFlight).toEqual({});
    expect(isBusy(view)).toBe(true);
  });

  test("(8813c565) a failed stop alert clears when the server says the turn ended", () => {
    const prefix: TurnEvent[] = [
      { type: "server-state", live: true, elapsedMs: 0, now: 100, messages: [] },
      { type: "stop-sent", stopId: 1, now: 200 },
      { type: "stop-failed", stopId: 1, message: "boom", now: 300 },
    ];
    expect(replay(prefix).stopError).toBe("boom");
    const view = replay([
      ...prefix,
      { type: "server-state", live: false, now: 400, messages: [] },
    ]);
    expect(view.stopError).toBeNull();
    expect(view.serverLive).toBe(false);
    expect(isBusy(view)).toBe(false);
  });

  test("(146c9b1e) a failed stop alert raised right after send stays through turn-start", () => {
    const prefix: TurnEvent[] = [
      { type: "send", now: 100 },
      { type: "stop-sent", stopId: 1, now: 200 },
      { type: "stop-failed", stopId: 1, message: "boom", now: 300 },
    ];
    expect(replay(prefix).stopError).toBe("boom");
    const view = replay([
      ...prefix,
      { type: "send", now: 400 },
      { type: "turn-start", elapsedMs: 0, now: 500, messages: [] },
    ]);
    expect(view.stopError).toBe("boom");
  });

  test("(bad1c57f) a failed stop alert clears at turn-end even while busy continues", () => {
    const prefix: TurnEvent[] = [
      { type: "stream", status: "streaming", now: 100 },
      { type: "server-state", live: true, elapsedMs: 0, now: 200, messages: [] },
      { type: "stop-sent", stopId: 1, now: 300 },
      { type: "stop-failed", stopId: 1, message: "boom", now: 400 },
    ];
    expect(replay(prefix).stopError).toBe("boom");
    const ended: TurnEvent[] = [
      ...prefix,
      { type: "turn-end", now: 500, messages: [] },
    ];
    expect(replay(ended).stopError).toBeNull();
    expect(isBusy(replay(ended))).toBe(true);
    const view = replay([
      ...ended,
      { type: "turn-start", elapsedMs: 0, now: 600, messages: [] },
    ]);
    expect(view.stopError).toBeNull();
  });

  test("(ecf66e99) a stop that fails after only the local stream was cancelled still shows the alert", () => {
    const view = replay([
      { type: "stream", status: "streaming", now: 100 },
      { type: "stop-sent", stopId: 1, now: 200 },
      { type: "stream", status: "ready", now: 300 },
      { type: "stop-failed", stopId: 1, message: "boom", now: 400 },
    ]);
    expect(view.stopError).toBe("boom");
    expect(isBusy(view)).toBe(false);
    const liveView = replay([
      { type: "server-state", live: true, elapsedMs: 0, now: 100, messages: [] },
      { type: "stream", status: "streaming", now: 200 },
      { type: "stop-sent", stopId: 1, now: 300 },
      { type: "stop-failed", stopId: 1, message: "boom", now: 400 },
      { type: "stream", status: "ready", now: 500 },
    ]);
    expect(liveView.stopError).toBe("boom");
    expect(liveView.eventsLive).toBe(true);
  });

  test("(144961d1) two stops sent, the first ok and the second failed, leave no alert", () => {
    const view = replay([
      { type: "send", now: 100 },
      { type: "stop-sent", stopId: 1, now: 200 },
      { type: "stop-sent", stopId: 2, now: 300 },
      { type: "stop-ok", stopId: 1, now: 400 },
      { type: "stop-failed", stopId: 2, message: "boom", now: 500 },
    ]);
    expect(view.stopError).toBeNull();
    expect(view.stopsInFlight).toEqual({});
  });
});

describe("reduceTurn work timer", () => {
  test("turn-start sets workStartedAt from elapsedMs and turn-end records tool work", () => {
    const user = message("u1", "user", [{ type: "text", text: "hi" }]);
    const settled = message("old", "assistant", [{ type: "text", text: "done" }]);
    const start: TurnEvent[] = [
      { type: "turn-start", elapsedMs: 5000, now: 10000, messages: [user, settled] },
    ];
    const started = replay(start);
    expect(started.workStartedAt).toBe(5000);
    expect(started.settledTailId).toBe("old");
    const reply = message("a1", "assistant", [toolPart]);
    const withTools = replay([
      ...start,
      { type: "turn-end", now: 17000, messages: [user, settled, reply] },
    ]);
    expect(withTools.finishedWork).toEqual({ id: "a1", durationMs: 12000 });
    const textReply = message("a2", "assistant", [{ type: "text", text: "answer" }]);
    const withoutTools = replay([
      ...start,
      { type: "turn-end", now: 17000, messages: [user, settled, textReply] },
    ]);
    expect(withoutTools.finishedWork).toBeNull();
  });

  test("send while idle starts the work timer and send while busy leaves it", () => {
    expect(replay([{ type: "send", now: 100 }]).workStartedAt).toBe(100);
    const view = replay([
      { type: "send", now: 100 },
      { type: "send", now: 500 },
    ]);
    expect(view.workStartedAt).toBe(100);
    expect(isBusy(view)).toBe(true);
  });
});
