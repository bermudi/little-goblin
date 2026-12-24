import { describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import {
  initialTurnView,
  isBusy,
  needsFreshConnection,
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

type Step = readonly [event: TurnEvent, now: number];

function replay(steps: readonly Step[]): TurnView {
  return steps.reduce<TurnView>(
    (view, [event, now]) => reduceTurn(view, event, now),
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
      [{ type: "send", sendId: 1 }, 100],
      [{ type: "stop-sent", stopId: 1 }, 200],
      [{ type: "stop-failed", stopId: 1, message: "boom" }, 300],
    ]);
    expect(view.stopError).toBe("boom");
    expect(view.stopsInFlight).toEqual({});
    expect(isBusy(view)).toBe(true);
  });

  test("(8813c565) a failed stop alert clears when the server says the turn ended", () => {
    const prefix: Step[] = [
      [{ type: "server-state", live: true, elapsedMs: 0, messages: [] }, 100],
      [{ type: "stop-sent", stopId: 1 }, 200],
      [{ type: "stop-failed", stopId: 1, message: "boom" }, 300],
    ];
    expect(replay(prefix).stopError).toBe("boom");
    const view = replay([
      ...prefix,
      [{ type: "server-state", live: false, messages: [] }, 400],
    ]);
    expect(view.stopError).toBeNull();
    expect(view.serverLive).toBe(false);
    expect(isBusy(view)).toBe(false);
  });

  test("(146c9b1e) a failed stop alert raised right after send stays through turn-start", () => {
    const prefix: Step[] = [
      [{ type: "send", sendId: 1 }, 100],
      [{ type: "stop-sent", stopId: 1 }, 200],
      [{ type: "stop-failed", stopId: 1, message: "boom" }, 300],
    ];
    expect(replay(prefix).stopError).toBe("boom");
    const view = replay([
      ...prefix,
      [{ type: "send", sendId: 1 }, 400],
      [{ type: "turn-start", elapsedMs: 0, messages: [] }, 500],
    ]);
    expect(view.stopError).toBe("boom");
  });

  test("(bad1c57f) a failed stop alert clears at turn-end even while busy continues", () => {
    const prefix: Step[] = [
      [{ type: "stream", status: "streaming" }, 100],
      [{ type: "server-state", live: true, elapsedMs: 0, messages: [] }, 200],
      [{ type: "stop-sent", stopId: 1 }, 300],
      [{ type: "stop-failed", stopId: 1, message: "boom" }, 400],
    ];
    expect(replay(prefix).stopError).toBe("boom");
    const ended: Step[] = [
      ...prefix,
      [{ type: "turn-end", messages: [] }, 500],
    ];
    expect(replay(ended).stopError).toBeNull();
    expect(isBusy(replay(ended))).toBe(true);
    const view = replay([
      ...ended,
      [{ type: "turn-start", elapsedMs: 0, messages: [] }, 600],
    ]);
    expect(view.stopError).toBeNull();
  });

  test("(ecf66e99) a stop that fails after only the local stream was cancelled still shows the alert", () => {
    const view = replay([
      [{ type: "stream", status: "streaming" }, 100],
      [{ type: "stop-sent", stopId: 1 }, 200],
      [{ type: "stream", status: "ready" }, 300],
      [{ type: "stop-failed", stopId: 1, message: "boom" }, 400],
    ]);
    expect(view.stopError).toBe("boom");
    expect(isBusy(view)).toBe(false);
    const liveView = replay([
      [{ type: "server-state", live: true, elapsedMs: 0, messages: [] }, 100],
      [{ type: "stream", status: "streaming" }, 200],
      [{ type: "stop-sent", stopId: 1 }, 300],
      [{ type: "stop-failed", stopId: 1, message: "boom" }, 400],
      [{ type: "stream", status: "ready" }, 500],
    ]);
    expect(liveView.stopError).toBe("boom");
    expect(liveView.eventsLive).toBe(true);
  });

  test("(144961d1) two stops sent, the first ok and the second failed, leave no alert", () => {
    const view = replay([
      [{ type: "send", sendId: 1 }, 100],
      [{ type: "stop-sent", stopId: 1 }, 200],
      [{ type: "stop-sent", stopId: 2 }, 300],
      [{ type: "stop-ok", stopId: 1 }, 400],
      [{ type: "stop-failed", stopId: 2, message: "boom" }, 500],
    ]);
    expect(view.stopError).toBeNull();
    expect(view.stopsInFlight).toEqual({});
  });
});

describe("reduceTurn send settlement (issue #1123)", () => {
  const connect: Step = [{ type: "connect" }, 0];
  const idle: Step = [{ type: "server-state", live: false, messages: [] }, 0];
  const send = (sendId: number): Step => [{ type: "send", sendId }, 0];
  const accepted = (sendId: number): Step => [{ type: "send-accepted", sendId }, 0];

  test("an idle state settles a send only from a connection opened after acceptance", () => {
    const early = replay([connect, send(1), accepted(1), idle]);
    expect(isBusy(early)).toBe(true);
    expect(needsFreshConnection(early)).toBe(true);
    const fresh = replay([connect, send(1), accepted(1), idle, connect, idle]);
    expect(isBusy(fresh)).toBe(false);
    expect(needsFreshConnection(fresh)).toBe(false);
  });

  test("an idle state never settles a send that is still in flight", () => {
    const inFlight: Step[] = [connect, idle, send(1), connect, idle];
    expect(isBusy(replay(inFlight))).toBe(true);
    expect(needsFreshConnection(replay(inFlight))).toBe(false);
    const landed = replay([...inFlight, accepted(1)]);
    expect(isBusy(landed)).toBe(true);
    expect(needsFreshConnection(landed)).toBe(true);
  });

  test("a connection that was in step before the send needs no fresh one", () => {
    const view = replay([connect, idle, send(1), accepted(1)]);
    expect(isBusy(view)).toBe(true);
    expect(needsFreshConnection(view)).toBe(false);
  });

  test("settling or failing one send leaves the other pending", () => {
    const both: Step[] = [connect, idle, send(1), accepted(1), send(2)];
    expect(replay([...both, connect, idle]).sends.map((s) => s.id)).toEqual([2]);
    const failed: Step = [{ type: "send-failed", sendId: 2 }, 0];
    expect(replay([...both, failed]).sends.map((s) => s.id)).toEqual([1]);
    expect(isBusy(replay([...both, failed, connect, idle]))).toBe(false);
  });
});

describe("reduceTurn work timer", () => {
  test("turn-start sets workStartedAt from elapsedMs and turn-end records tool work", () => {
    const user = message("u1", "user", [{ type: "text", text: "hi" }]);
    const settled = message("old", "assistant", [{ type: "text", text: "done" }]);
    const start: Step[] = [
      [{ type: "turn-start", elapsedMs: 5000, messages: [user, settled] }, 10000],
    ];
    const started = replay(start);
    expect(started.workStartedAt).toBe(5000);
    expect(started.settledTailId).toBe("old");
    const reply = message("a1", "assistant", [toolPart]);
    const withTools = replay([
      ...start,
      [{ type: "turn-end", messages: [user, settled, reply] }, 17000],
    ]);
    expect(withTools.finishedWork).toEqual({ id: "a1", durationMs: 12000 });
    const textReply = message("a2", "assistant", [{ type: "text", text: "answer" }]);
    const withoutTools = replay([
      ...start,
      [{ type: "turn-end", messages: [user, settled, textReply] }, 17000],
    ]);
    expect(withoutTools.finishedWork).toBeNull();
  });

  test("send while idle starts the work timer and send while busy leaves it", () => {
    expect(replay([[{ type: "send", sendId: 1 }, 100]]).workStartedAt).toBe(100);
    const view = replay([
      [{ type: "send", sendId: 1 }, 100],
      [{ type: "send", sendId: 1 }, 500],
    ]);
    expect(view.workStartedAt).toBe(100);
    expect(isBusy(view)).toBe(true);
  });
});

describe("what one turn leaves for the next", () => {
  const user = message("u1", "user", [{ type: "text", text: "go" }]);
  const worked = message("a1", "assistant", [toolPart, { type: "text", text: "done" }]);
  const stream = (status: "submitted" | "streaming" | "ready"): TurnEvent => ({ type: "stream", status });

  test("a turn the client has only just submitted is already busy", () => {
    expect(isBusy(replay([[stream("submitted"), 1]]))).toBe(true);
  });

  test("the previous reply is not the answer to a newer message", () => {
    expect(replyStarted([worked, user])).toBe(false);
  });

  test("only a reply that used tools keeps a time worked", () => {
    const talked = message("a2", "assistant", [{ type: "tool-ui", toolCallId: "ui", state: "output-available", input: {}, output: "shown" }, { type: "text", text: "hi" }]);
    const view = replay([[stream("streaming"), 100], [{ type: "turn-end", messages: [user, talked] }, 400]]);
    expect(view.finishedWork).toBeNull();
    expect(replay([[stream("streaming"), 100], [{ type: "turn-end", messages: [user, worked] }, 400]]).finishedWork)
      .toEqual({ id: "a1", durationMs: 300 });
  });

  test("a turn started elsewhere drops the last turn's time worked", () => {
    const view = replay([
      [stream("streaming"), 100],
      [{ type: "turn-end", messages: [user, worked] }, 400],
      [{ type: "turn-start", messages: [user, worked] }, 900],
    ]);
    expect(view.finishedWork).toBeNull();
  });

  test("the next turn's clock starts when it starts", () => {
    const view = replay([
      [stream("streaming"), 100],
      [stream("ready"), 400],
      [stream("streaming"), 9000],
    ]);
    expect(view.workStartedAt).toBe(9000);
  });

  test("a message put back in the queue no longer holds the chat busy", () => {
    expect(isBusy(replay([[{ type: "send", sendId: 1 }, 100], [{ type: "pending" }, 200]]))).toBe(false);
  });

  test("a late Stop answer leaves the next turn alone", () => {
    const running = replay([
      [stream("streaming"), 100],
      [{ type: "stop-sent", stopId: 1 }, 150],
      [{ type: "turn-end", messages: [] }, 200],
      [{ type: "turn-start", messages: [] }, 300],
    ]);
    const after = reduceTurn(running, { type: "stop-ok", stopId: 1 }, 400);
    expect(after.busyEpoch).toBe(running.busyEpoch);
    expect(after.stopsInFlight).toEqual({});
  });
});
