// The desktop native tool: flat action schema, derived (never taken)
// lease holders, per-action required fields, shot → audited path, and
// workspace containment on both file directions. The Desktops dep is
// faked at the interface — what the tests pin is that bad input never
// reaches the pool.

import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DesktopError, DesktopLeaseError, type Desktops } from "../../desktops.ts";
import { BoundaryError } from "../../boundary-error.ts";
import { localTime } from "../../local-time.ts";
import { type DesktopRow, type LeaseHolder } from "../../desktops-store.ts";
import { desktopInputSchema, desktopTool, type DesktopToolDeps } from "./desktop.ts";

const CONV = "dm:test";
const opts = { toolCallId: "t1", messages: [], context: {} };

let dirs: string[] = [];
afterEach(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
	dirs = [];
});

function fakeRow(over: Partial<DesktopRow> = {}): DesktopRow {
	return {
		name: "d1",
		container: "goblin-desk-d1",
		image: "localhost/goblin-desktop:1",
		network: false,
		reserved: false,
		leaseKind: null,
		leaseId: null,
		leaseExpiresAt: null,
		lastObsId: null,
		lastObsUsed: false,
		lastObsHash: null,
		lastActSig: null,
		lastActFrameHash: null,
		shotSeq: 0,
		createdAt: 1,
		lastUsedAt: 1,
		...over,
	};
}

type CaptureGate = NonNullable<DesktopToolDeps["browserSignins"]>["captureGate"];

const REFUSED = "captures are off until the page is clear: another task's sign-in session is on this desktop. Ask the operator to take over.";

function rig(
	over: Partial<Desktops>,
	workspace = mkdtempSync(join(tmpdir(), "goblin-dt-")),
	captureGate: CaptureGate = async () => ({ ok: true }),
) {
	dirs.push(workspace);
	const calls: { name: string; args: unknown[] }[] = [];
	const rec =
		<A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
		(...a: A): R => {
			calls.push({ name, args: a });
			return fn(...a);
		};
	const desktops: Desktops = {
		close: () => {},
		allocate: rec("allocate", async () => ({ row: fakeRow() })),
		list: () => [fakeRow()],
		get: () => fakeRow(),
		claim: rec("claim", async () => fakeRow({ leaseKind: "conversation", leaseId: CONV })),
		release: rec("release", async () => {}),
		handoff: rec("handoff", async () => {}),
		takeControl: rec("takeControl", async () => fakeRow({ leaseKind: "operator" })),
		renewControl: rec("renewControl", async () => {}),
		openLiveView: rec("openLiveView", async () => {
			throw new Error("no live view in this rig");
		}),
		reserve: rec("reserve", async () => {}),
		setNetwork: rec("setNetwork", async () => {}),
		destroy: rec("destroy", async () => {}),
		screenshot: rec("screenshot", async () => ({
			id: "obs-1",
			path: "/state/desktops/d1/shot-1.png",
			bytes: new Uint8Array([1]),
		})),
		inspect: rec("inspect", async () => ({ id: "obs-2", state: {} })),
		act: rec("act", async () => ({ result: {} })),
		cpIn: rec("cpIn", async () => ({})),
		catFile: rec("catFile", async () => ({ data: new TextEncoder().encode("desk-bytes") })),
		...over,
	};
	const deps: DesktopToolDeps = { conversation: CONV, workspace, desktops, browserSignins: { captureGate } };
	return { tool: desktopTool(deps), calls, workspace };
}

describe("desktop tool stop", () => {
	test.each([
		["allocate", { action: "new", name: "d1" }],
		["claim", { action: "claim", name: "d1" }],
		["release", { action: "release", name: "d1" }],
		["handoff", { action: "handoff", name: "d1", to_holder: "operator" }],
		["reserve", { action: "reserve", name: "d1", reserved: true }],
	] as const)("%s receives the call's abort signal", async (method, input) => {
		const { tool, calls } = rig({});
		const abortSignal = new AbortController().signal;
		await tool.execute(input, { toolCallId: "t1", abortSignal });
		expect(calls.map((c) => c.name)).toEqual([method]);
		expect(calls[0]!.args.at(-1)).toEqual({ abortSignal });
	});
});

describe("desktopInputSchema", () => {
	test("accepts every action's valid shape", () => {
		const valid = [
			{ action: "new", name: "d1" },
			{ action: "new", name: "d1", image: "localhost/goblin-desktop:1" },
			{ action: "list" },
			{ action: "shot", name: "d1" },
			{ action: "claim", name: "d1" },
			{ action: "claim", name: "d1", holder: "conversation" },
			{ action: "release", name: "d1" },
			{ action: "handoff", name: "d1", to_holder: "operator" },
			{ action: "handoff", name: "d1", to_holder: "conversation" },
			{ action: "reserve", name: "d1", reserved: true },
			{ action: "network", name: "d1", enabled: true },
			{ action: "import", name: "d1", from: "a.txt", to: "/home/desk/a.txt" },
			{ action: "export", name: "d1", from: "/home/desk/out.bin" },
			{ action: "destroy", name: "d1" },
		];
		for (const v of valid) expect(desktopInputSchema.safeParse(v).success).toBe(true);
	});

	test("rejects missing fields, bad names, flag-shaped images, forged holders", () => {
		const invalid = [
			{ action: "new" },
			{ action: "shot" },
			{ action: "claim", name: "D 1" },
			{ action: "new", name: "d1", image: "--privileged" },
			{ action: "claim", name: "d1", holder: "run:5" }, // forged holder id
			{ action: "claim", name: "d1", holder: "operator" }, // never act AS the operator
			{ action: "release", name: "d1", holder: "operator" },
			{ action: "destroy", name: "d1", holder: "operator" },
			{ action: "handoff", name: "d1", holder: "operator", to_holder: "conversation" },
			{ action: "handoff", name: "d1" }, // no to_holder
			{ action: "reserve", name: "d1" },
			{ action: "network", name: "d1" },
			{ action: "import", name: "d1", from: "a" }, // no to
			{ action: "export", name: "d1" }, // no from
			{ action: "act", name: "d1", tool: "click" }, // no act surface at all
		];
		for (const v of invalid) expect(desktopInputSchema.safeParse(v).success).toBe(false);
	});
});

describe("desktop tool", () => {
	test("shot returns the audited path and observation id, never bytes", async () => {
		const { tool } = rig({});
		const out = (await tool.execute!({ action: "shot", name: "d1" }, opts)) as Record<
			string,
			unknown
		>;
		expect(out.observation_id).toBe("obs-1");
		expect(String(out.path)).toContain("shot-1.png");
		expect(out.bytes).toBeUndefined();
	});

	test("shot and export are refused before any capture while a sign-in is held, on that desktop only", async () => {
		const asked: string[] = [];
		const { tool, calls, workspace } = rig({}, undefined, async (conversation, desktop) => {
			asked.push(`${conversation}:${desktop}`);
			return desktop === "d1" ? { ok: false, reason: REFUSED } : { ok: true };
		});
		expect(await tool.execute!({ action: "shot", name: "d1" }, opts)).toEqual({ error: REFUSED });
		expect(await tool.execute!({ action: "export", name: "d1", from: "/home/desk/page.pdf" }, opts)).toEqual({ error: REFUSED });
		expect(calls).toEqual([]);
		expect(asked).toEqual([`${CONV}:d1`, `${CONV}:d1`]);
		expect(existsSync(join(workspace, "desktop-out"))).toBe(false);
		expect(await tool.execute!({ action: "shot", name: "d2" }, opts)).toMatchObject({ observation_id: "obs-1" });
	});

	test("a sign-in filled during a shot or export withholds it and leaves no file", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		const frame = join(workspace, "frame.png");
		let held = false;
		const { tool } = rig({
			screenshot: async () => {
				writeFileSync(frame, "frame");
				held = true;
				return { id: "obs-1", path: frame, bytes: new Uint8Array([1]) };
			},
			catFile: async () => {
				held = true;
				return { data: new TextEncoder().encode("page") };
			},
		}, workspace, async () => held ? { ok: false, reason: REFUSED } : { ok: true });
		expect(await tool.execute!({ action: "shot", name: "d1" }, opts)).toEqual({ error: REFUSED });
		expect(existsSync(frame)).toBe(false);
		held = false;
		expect(await tool.execute!({ action: "export", name: "d1", from: "/home/desk/page.pdf" }, opts)).toEqual({ error: REFUSED });
		expect(existsSync(join(workspace, "desktop-out"))).toBe(false);
	});

	test("a sign-in check that fails after the capture leaves no file", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		const frame = join(workspace, "frame.png");
		let checks = 0;
		const { tool } = rig({
			screenshot: async () => {
				writeFileSync(frame, "frame");
				return { id: "obs-1", path: frame, bytes: new Uint8Array([1]) };
			},
		}, workspace, async () => {
			if (++checks === 2) throw new Error("hold lookup failed");
			return { ok: true };
		});
		await expect(tool.execute!({ action: "shot", name: "d1" }, opts)).rejects.toThrow("hold lookup failed");
		expect(existsSync(frame)).toBe(false);
	});

	test("export never hands out a leftover capture file from inside the desktop", async () => {
		const { tool, calls } = rig({});
		const out = await tool.execute!({ action: "export", name: "d1", from: "/var/run/desk/.shot-1766800000000.png" }, opts);
		expect(out).toEqual({ error: "export refused: that is a desktop capture file. Use shot instead." });
		expect(calls).toEqual([]);
	});

	test("claim always acts as this conversation — never as the operator", async () => {
		const { tool, calls } = rig({});
		await tool.execute!({ action: "claim", name: "d1" }, opts);
		await tool.execute!({ action: "claim", name: "d1", holder: "conversation" }, opts);
		const holders = calls.filter((c) => c.name === "claim").map((c) => c.args[1] as LeaseHolder);
		expect(holders).toEqual([
			{ kind: "conversation", id: CONV },
			{ kind: "conversation", id: CONV },
		]);
	});

	test("a claim that reconciled the desktop returns its note; a clean claim returns none", async () => {
		const note =
			"desktop container was gone — recreated fresh; its previous contents and lease are gone";
		const dirty = rig({
			claim: async () => ({
				...fakeRow({ leaseKind: "conversation", leaseId: CONV }),
				note,
			}),
		});
		const out = (await dirty.tool.execute!({ action: "claim", name: "d1" }, opts)) as Record<
			string,
			unknown
		>;
		expect(out.note).toBe(note);
		const clean = rig({});
		const cleanOut = (await clean.tool.execute!({ action: "claim", name: "d1" }, opts)) as Record<
			string,
			unknown
		>;
		expect(cleanOut.note).toBeUndefined();
	});

	test("the operator is a handoff destination only, never the acting holder", async () => {
		const { tool, calls } = rig({});
		// A forged self holder fails validation in execute's re-parse —
		// the pool is never reached.
		for (const raw of [
			{ action: "release", name: "d1", holder: "operator" },
			{ action: "destroy", name: "d1", holder: "operator" },
			{ action: "handoff", name: "d1", holder: "operator", to_holder: "conversation" },
		]) {
			const out = (await tool.execute!(raw as never, opts)) as Record<string, unknown>;
			expect(String(out.error)).toContain("invalid desktop call");
		}
		expect(calls.length).toBe(0);
	});

	test("handoff requires both ends — from derived, to from the enum", async () => {
		const { tool, calls } = rig({});
		await tool.execute!({ action: "handoff", name: "d1", to_holder: "operator" }, opts);
		const args = calls.find((c) => c.name === "handoff")!.args;
		expect(args[1]).toEqual({ kind: "conversation", id: CONV });
		expect(args[2]).toEqual({ kind: "operator" });
	});

	test("import refuses out-of-workspace sources before cpIn", async () => {
		const ws = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		const { tool, calls } = rig({}, ws);
		const out = (await tool.execute!(
			{ action: "import", name: "d1", from: "../outside.txt", to: "/home/desk/x" },
			opts,
		)) as Record<string, unknown>;
		expect(String(out.error)).toContain("outside the workspace");
		expect(calls.some((c) => c.name === "cpIn")).toBe(false);
	});

	test("import stages a copy — cpIn never sees the workspace path", async () => {
		const ws = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		writeFileSync(join(ws, "payload.txt"), "x");
		const { tool, calls } = rig({}, ws);
		const out = (await tool.execute!(
			{ action: "import", name: "d1", from: "payload.txt", to: "/home/desk/payload.txt" },
			opts,
		)) as Record<string, unknown>;
		expect(out.error).toBeUndefined();
		const cp = calls.find((c) => c.name === "cpIn")!.args;
		expect(cp[0]).toBe("d1");
		expect(String(cp[1])).not.toBe(join(ws, "payload.txt")); // staged copy
		expect(cp[2]).toBe("/home/desk/payload.txt");
	});

	test("an import source swapped while staging cannot read outside the workspace", async () => {
		const { tool, workspace } = rig({
			cpIn: async (_name, staged) => {
				expect(readFileSync(staged, "utf8")).not.toBe("outside");
				return {};
			},
		});
		const outsideDir = mkdtempSync(join(tmpdir(), "goblin-dt-out-"));
		dirs.push(outsideDir);
		const source = join(workspace, "payload.txt");
		const outside = join(outsideDir, "payload.txt");
		writeFileSync(source, "inside");
		writeFileSync(outside, "outside");
		const pending = tool.execute!(
			{ action: "import", name: "d1", from: "payload.txt", to: "/tmp/payload" },
			opts,
		);
		unlinkSync(source);
		symlinkSync(outside, source);
		const result = (await pending) as Record<string, unknown>;
		expect(String(result.error)).toContain("outside the workspace");
	});

	test("absolute export destinations are refused before a guest read or host write", async () => {
		const { tool, calls, workspace } = rig({});
		const result = (await tool.execute!(
			{ action: "export", name: "d1", from: "/tmp/report.txt", to: "/report.txt" },
			opts,
		)) as Record<string, unknown>;
		expect(String(result.error)).toContain("workspace-relative");
		expect(calls.some((call) => call.name === "catFile")).toBe(false);
		expect(existsSync(join(workspace, "report.txt"))).toBe(false);
	});

	test("export lands under the workspace via the boundary helper", async () => {
		const ws = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		const { tool, calls } = rig({}, ws);
		const out = (await tool.execute!(
			{ action: "export", name: "d1", from: "/home/desk/out.bin", to: "deskout/o.bin" },
			opts,
		)) as Record<string, unknown>;
		expect(out.error).toBeUndefined();
		expect(out.exported).toBe(join("deskout", "o.bin"));
		expect(calls.find((c) => c.name === "catFile")!.args[1]).toBe("/home/desk/out.bin");
		const bad = (await tool.execute!(
			{ action: "export", name: "d1", from: "/home/desk/out.bin", to: "../evil" },
			opts,
		)) as Record<string, unknown>;
		expect(String(bad.error)).toContain("outside the workspace");
	});

	test("network and import hand the turn's abort signal to the pool", async () => {
		const ws = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		writeFileSync(join(ws, "payload.txt"), "x");
		const { tool, calls } = rig({}, ws);
		const ctl = new AbortController();
		const signalOpts = { ...opts, abortSignal: ctl.signal };
		await tool.execute!({ action: "network", name: "d1", enabled: true }, signalOpts);
		expect(calls.find((c) => c.name === "setNetwork")!.args[2]).toEqual({
			abortSignal: ctl.signal,
		});
		await tool.execute!(
			{ action: "import", name: "d1", from: "payload.txt", to: "/home/desk/p.txt" },
			signalOpts,
		);
		expect(calls.find((c) => c.name === "cpIn")!.args[3]).toEqual({
			abortSignal: ctl.signal,
		});
	});

	test("a pre-aborted call never reaches the pool — network and import", async () => {
		const ws = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		writeFileSync(join(ws, "payload.txt"), "x");
		const { tool, calls } = rig({}, ws);
		const aborted = { ...opts, abortSignal: AbortSignal.abort() };
		await expect(
			tool.execute!({ action: "network", name: "d1", enabled: true }, aborted),
		).rejects.toThrow();
		await expect(
			tool.execute!(
				{ action: "import", name: "d1", from: "payload.txt", to: "/home/desk/p.txt" },
				aborted,
			),
		).rejects.toThrow();
		expect(calls.length).toBe(0);
	});

	test("a turn stopped during the copy writes nothing further", async () => {
		const ws = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		const ctl = new AbortController();
		const { tool } = rig({
			catFile: async () => {
				ctl.abort();
				return { data: Buffer.from("late") };
			},
		}, ws);
		await expect(
			tool.execute!({ action: "export", name: "d1", from: "/home/desk/a.txt", to: "a.txt" }, { ...opts, abortSignal: ctl.signal }),
		).rejects.toThrow();
		expect(existsSync(join(ws, "a.txt"))).toBe(false);
	});

	test("an import leaves no staged copy behind", async () => {
		const ws = mkdtempSync(join(tmpdir(), "goblin-dt-"));
		writeFileSync(join(ws, "payload.txt"), "x");
		let staged = "";
		const { tool } = rig({
			cpIn: async (_name, from) => {
				staged = from;
				return {};
			},
		}, ws);
		await tool.execute!({ action: "import", name: "d1", from: "payload.txt", to: "/home/desk/p.txt" }, opts);
		expect(staged).not.toBe("");
		expect(existsSync(dirname(staged))).toBe(false);
	});

	test("turning the network on warns what the desktop can then reach; off does not", async () => {
		const { tool } = rig({});
		expect(await tool.execute!({ action: "network", name: "d1", enabled: true }, opts)).toHaveProperty("warning");
		expect(await tool.execute!({ action: "network", name: "d1", enabled: false }, opts)).not.toHaveProperty("warning");
	});

	test("pool refusals surface as errors, not throws", async () => {
		const { tool } = rig({
			release: async () => {
				throw new DesktopLeaseError("desktop d1 is controlled by run #7");
			},
		});
		const out = (await tool.execute!({ action: "release", name: "d1" }, opts)) as Record<
			string,
			unknown
		>;
		expect(String(out.error)).toContain("controlled by run #7");
	});

	test("desktop tool exposes boundary kind and preserves lease refusal text", async () => {
		const transient = rig({
			release: async () => { throw new BoundaryError("podman", "transient", "daemon down"); },
		});
		const transientOut = await transient.tool.execute!({ action: "release", name: "d1" }, opts) as Record<string, unknown>;
		expect(transientOut.error).toContain("transient podman error (retry may succeed)");
		const lease = rig({
			release: async () => { throw new DesktopLeaseError("lease held"); },
		});
		const leaseOut = await lease.tool.execute!({ action: "release", name: "d1" }, opts) as Record<string, unknown>;
		expect(leaseOut.error).toBe("lease held");
	});
});

test("a lease expiry reads in the operator's zone", async () => {
	const leaseExpiresAt = Date.parse("2027-01-01T03:10:00.000Z");
	const { tool } = rig({
		claim: async () => fakeRow({ leaseKind: "conversation", leaseId: CONV, leaseExpiresAt }),
	});
	const out = await tool.execute!({ action: "claim", name: "d1" }, { toolCallId: "t" } as never);
	expect(JSON.stringify(out)).toContain(localTime("2027-01-01T03:10:00.000Z"));
});
