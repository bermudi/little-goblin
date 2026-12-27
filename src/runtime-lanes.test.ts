import { expect, test } from "bun:test";
import type { Message } from "./message.ts";
import { LaneRegistry, type QueuedTurn } from "./runtime-lanes.ts";
import { RecordingSink } from "./testkit.ts";

function pendingTurn(id: string, mode: "steer" | "followUp"): QueuedTurn {
	const message: Message = {
		id,
		role: "user",
		parts: [{ type: "text", text: id }],
	};
	return {
		seq: null,
		pending: { id, mode },
		message,
		sink: new RecordingSink(),
		doneSent: false,
	};
}

function materialize(turns: QueuedTurn[]): void {
	for (const turn of turns) {
		turn.seq = turns.indexOf(turn) + 1;
		delete turn.pending;
	}
}

test("a failed claim callback restores the pending prefix to its original lane position", () => {
	const lanes = new LaneRegistry();
	const followUp = pendingTurn("follow-up", "followUp");
	const steer = pendingTurn("steer", "steer");
	for (const turn of [followUp, steer]) lanes.enqueue("app/test", turn);

	expect(() =>
		lanes.claim("app/test", true, false, () => {
			throw new Error("database transaction failed");
		}, true),
	).toThrow("database transaction failed");

	const stillFoldable = lanes.claim("app/test", true, false, materialize, true);
	expect(stillFoldable.map((turn) => turn.message.id)).toEqual(["steer"]);
	const stillQueued = lanes.claim("app/test", true);
	expect(stillQueued.map((turn) => turn.message.id)).toEqual(["follow-up"]);
});

test("fold claims steers past follow-ups; the drain keeps the follow-up next", () => {
	const lanes = new LaneRegistry();
	const followUp = pendingTurn("follow-up", "followUp");
	const steer = pendingTurn("steer", "steer");
	for (const turn of [followUp, steer]) lanes.enqueue("app/test", turn);

	expect(lanes.claimablePending("app/test", true)).toBe(true);
	const folded = lanes.claim("app/test", true, false, materialize, true);
	expect(folded.map((turn) => turn.message.id)).toEqual(["steer"]);
	expect(steer.seq).not.toBeNull();
	expect(steer.pending).toBeUndefined();
	expect(lanes.pendingSeqs("app/test")).toEqual(new Set());

	const nextTurn = lanes.claim("app/test", true, true, materialize);
	expect(nextTurn.map((turn) => turn.message.id)).toEqual(["follow-up"]);
	expect(lanes.claimablePending("app/test", true)).toBe(false);
});

test("unrequeued steers return ahead of follow-ups without changing their order", () => {
	const lanes = new LaneRegistry();
	const followUp = pendingTurn("follow-up", "followUp");
	const firstSteer = pendingTurn("first-steer", "steer");
	const secondSteer = pendingTurn("second-steer", "steer");
	for (const turn of [followUp, firstSteer, secondSteer]) lanes.enqueue("app/test", turn);

	const folded = lanes.claim("app/test", true, false, materialize, true);
	expect(folded.map((turn) => turn.message.id)).toEqual(["first-steer", "second-steer"]);
	lanes.unrequeue("app/test", folded);

	expect(lanes.claim("app/test", true, true, materialize).map((turn) => turn.message.id)).toEqual([
		"first-steer",
		"second-steer",
		"follow-up",
	]);
});

test("a failed dequeue restores a removed middle item at its original position", () => {
	const lanes = new LaneRegistry();
	const first = pendingTurn("first", "steer");
	const middle = pendingTurn("middle", "followUp");
	const last = pendingTurn("last", "steer");
	for (const turn of [first, middle, last]) lanes.enqueue("app/test", turn);

	const removed = lanes.removePending("app/test", "middle");
	expect(removed?.index).toBe(1);
	expect(() => {
		try {
			throw new Error("pending row delete failed");
		} catch (err) {
			if (removed !== null) lanes.restorePending("app/test", removed.turn, removed.index);
			throw err;
		}
	}).toThrow("pending row delete failed");

	expect(lanes.claim("app/test", true).map((turn) => turn.message.id)).toEqual([
		"first",
		"middle",
		"last",
	]);
});

function admittedTurn(id: string, seq: number): QueuedTurn {
	return {
		seq,
		message: { id, role: "user", parts: [{ type: "text", text: id }] },
		sink: new RecordingSink(),
		doneSent: false,
	};
}

test("only queued follow-ups do not count as new input that should cut a tool run short", () => {
	const lanes = new LaneRegistry();
	lanes.enqueue("app/test", pendingTurn("later", "followUp"));
	expect(lanes.claimablePending("app/test", true)).toBe(false);
	lanes.enqueue("app/test", pendingTurn("now", "steer"));
	expect(lanes.claimablePending("app/test", true)).toBe(true);
});

test("a message counts as admitted only for its own event, until it is answered or released", () => {
	const lanes = new LaneRegistry();
	const turn = admittedTurn("m", 4);
	lanes.enqueue("app/test", turn);
	expect(lanes.isAdmitted("app/test", "m", 4)).toBe(true);
	expect(lanes.isAdmitted("app/test", "m", 9)).toBe(false);
	turn.doneSent = true;
	expect(lanes.isAdmitted("app/test", "m", 4)).toBe(false);
	turn.doneSent = false;
	turn.release!();
	expect(lanes.isAdmitted("app/test", "m", 4)).toBe(false);
});

test("a queued compaction alone keeps the chat busy, and stopping it counts as stopping something", () => {
	const lanes = new LaneRegistry();
	lanes.enqueueCompact({ conv: { id: "app/test" } as never, reason: "manual", resolve() {}, reject() {} });
	expect(lanes.busy("app/test")).toBe(true);
	expect(lanes.dropAll("app/test").stopped).toBe(true);
	expect(lanes.busy("app/test")).toBe(false);
});

test("a drain that ends with input still queued keeps it", () => {
	const lanes = new LaneRegistry();
	lanes.beginDrain("app/test");
	lanes.enqueue("app/test", admittedTurn("m", 1));
	lanes.endDrain("app/test");
	expect(lanes.busy("app/test")).toBe(true);
	expect(lanes.claim("app/test", true).map((turn) => turn.message.id)).toEqual(["m"]);
});

test("shutdown keeps waiting on the running drain when more work arrives", async () => {
	const lanes = new LaneRegistry();
	const running = Promise.withResolvers<void>();
	lanes.startDraining("app/test", () => {
		lanes.beginDrain("app/test");
		return running.promise;
	});
	lanes.startDraining("app/test", () => Promise.resolve());
	let settled = false;
	const waiting = Promise.all(lanes.drainingPromises()).then(() => {
		settled = true;
	});
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(settled).toBe(false);
	running.resolve();
	await waiting;
});

test("an older run letting go does not take the stop button away from the newer one", () => {
	for (const [hold, release] of [
		["registerController", "releaseController"],
		["holdCompactController", "releaseCompactController"],
	] as const) {
		const lanes = new LaneRegistry();
		const older = new AbortController();
		const newer = new AbortController();
		lanes[hold]("app/test", older);
		lanes[hold]("app/test", newer);
		lanes[release]("app/test", older);
		lanes.dropAll("app/test");
		expect(newer.signal.aborted, release).toBe(true);
	}
});

test("one failing event listener does not silence the others, and a removed one hears nothing", () => {
	const lanes = new LaneRegistry();
	const heard: string[] = [];
	lanes.subscribeConversation("app/test", () => {
		throw new Error("socket closed");
	});
	const off = lanes.subscribeConversation("app/test", (event) => heard.push(event.type));
	lanes.emitConversation("app/test", { type: "history" });
	off();
	lanes.emitConversation("app/test", { type: "turn-end" });
	expect(heard).toEqual(["history"]);
});

test("a withdrawn input is no reason to cut a tool run short, and what waits behind it can still join", () => {
	const lanes = new LaneRegistry();
	const fire = admittedTurn("fire", 4);
	fire.isolated = true;
	let reason: string | null = null;
	fire.sink = Object.assign(new RecordingSink(), { withdrawn: () => reason });
	lanes.enqueue("app/test", fire);
	expect(lanes.holdWithdrawn("app/test")).toEqual([]);
	reason = "paused";
	expect(lanes.claimablePending("app/test", true)).toBe(false);
	lanes.enqueue("app/test", pendingTurn("typed", "steer"));
	expect(lanes.claimablePending("app/test", true)).toBe(true);

	expect(lanes.holdWithdrawn("app/test")).toEqual(["paused"]);
	expect(lanes.holdWithdrawn("app/test")).toEqual([]);
	expect(lanes.claim("app/test", true, false, materialize, true).map((turn) => turn.message.id)).toEqual(["typed"]);
	expect(lanes.pendingSeqs("app/test")).toEqual(new Set([4]));
	reason = null;
	expect(lanes.takeWithdrawn("app/test")).toEqual([{ turn: fire, reason: "paused" }]);
});
