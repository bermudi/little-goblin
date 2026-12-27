import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { exportBytes, readImport } from "../../box-files.ts";
import { imageRefSchema } from "../../config-schema.ts";
import type { Desktops } from "../../desktops.ts";
import type { DesktopRow, LeaseHolder } from '../../desktops-store.ts';
import { BoundaryError } from "../../boundary-error.ts";
import { localTime } from "../../local-time.ts";
import { DesktopLeaseError } from "../../desktops.ts";
import type { BrowserSignins } from "../../browser-signins.ts";
import { discardFrame, gatedCapture } from "./desktop-capture.ts";

export interface DesktopToolDeps {
	conversation: string;
	workspace: string;
	desktops: Desktops;
	browserSignins: Pick<BrowserSignins, "captureGate"> | undefined;
}

const POOL_CAPTURE_FILE = /^\.shot-\d+\.png$/;

const nameSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9-]{0,30}$/, "desktop names are [a-z0-9-], 1-31 chars");
const holderSchema = z.enum(["conversation"]);
const targetHolderSchema = z.enum(["conversation", "operator"]);

const newSchema = z.object({
	action: z.literal("new"),
	name: nameSchema,
	image: imageRefSchema.optional(),
});
const listSchema = z.object({ action: z.literal("list") });
const shotSchema = z.object({ action: z.literal("shot"), name: nameSchema });
const claimSchema = z.object({
	action: z.literal("claim"),
	name: nameSchema,
	holder: holderSchema.optional(),
});
const releaseSchema = z.object({
	action: z.literal("release"),
	name: nameSchema,
	holder: holderSchema.optional(),
});
const handoffSchema = z.object({
	action: z.literal("handoff"),
	name: nameSchema,
	holder: holderSchema.optional(),
	to_holder: targetHolderSchema,
});
const reserveSchema = z.object({
	action: z.literal("reserve"),
	name: nameSchema,
	reserved: z.boolean(),
});
const networkSchema = z.object({
	action: z.literal("network"),
	name: nameSchema,
	enabled: z.boolean(),
});
const importSchema = z.object({
	action: z.literal("import"),
	name: nameSchema,
	from: z.string().min(1),
	to: z.string().min(1),
});
const exportSchema = z.object({
	action: z.literal("export"),
	name: nameSchema,
	from: z.string().min(1),
	to: z.string().min(1).optional(),
});
const destroySchema = z.object({
	action: z.literal("destroy"),
	name: nameSchema,
	holder: holderSchema.optional(),
});

const actionSchema = z.discriminatedUnion("action", [
	newSchema,
	listSchema,
	shotSchema,
	claimSchema,
	releaseSchema,
	handoffSchema,
	reserveSchema,
	networkSchema,
	importSchema,
	exportSchema,
	destroySchema,
]);

export const desktopInputSchema = z
	.object({
		action: z.enum([
			"new",
			"list",
			"shot",
			"claim",
			"release",
			"handoff",
			"reserve",
			"network",
			"import",
			"export",
			"destroy",
		]),
		name: nameSchema.optional(),
		image: newSchema.shape.image,
		enabled: networkSchema.shape.enabled.optional(),
		reserved: reserveSchema.shape.reserved.optional(),
		holder: holderSchema.optional(),
		to_holder: targetHolderSchema.optional(),
		from: importSchema.shape.from.optional(),
		to: importSchema.shape.to.optional(),
	})
	.superRefine((value, ctx) => {
		const result = actionSchema.safeParse(value);
		if (!result.success)
			for (const issue of result.error.issues) {
				ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
			}
	});

function view(row: DesktopRow) {
	return {
		name: row.name,
		image: row.image,
		network: row.network,
		reserved: row.reserved,
		lease:
			row.leaseKind === null
				? undefined
				: {
						kind: row.leaseKind,
						id: row.leaseId ?? undefined,
						expires_at:
							row.leaseExpiresAt === null ? undefined : localTime(new Date(row.leaseExpiresAt).toISOString()),
					},
	};
}

const DESKTOP_TOOL_DESCRIPTION =
	"Manage the shared pool of isolated desktops, not the operator's own screen. new allocates a named desktop, network off; list shows desktops and exclusive controller leases. shot returns an audited screenshot path for send_file, not input control. claim, release, and handoff manage this conversation's lease — handoff can pass it to the operator, but you can never act as the operator; an operator-held lease ends only by expiry. You cannot take a live lease from another holder. reserve pins against idle cleanup. network toggles access live; when on, the desktop can reach the internet and the operator's LAN/tailnet. import copies a workspace-contained regular file into the desktop as the desk user — it cannot write where desk cannot; export copies a regular desktop file into the workspace (100 MiB cap). Files outside the workspace must be deliberately copied there first. destroy refuses another holder's live lease. Use a computer agent child to send desktop input; observing is shared but input control is exclusive.";

export const desktopTool = (deps: DesktopToolDeps) => {
	const selfHolder = (): LeaseHolder => ({ kind: "conversation", id: deps.conversation });
	const targetHolderOf = (h: "conversation" | "operator"): LeaseHolder =>
		h === "operator" ? { kind: "operator" } : selfHolder();
	return defineTool({
		description: DESKTOP_TOOL_DESCRIPTION,
		input: desktopInputSchema,
		execute: async (raw, { abortSignal }) => {
			const parsed = actionSchema.safeParse(raw);
			if (!parsed.success) {
				return {
					error: `invalid desktop call: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
				};
			}
			const input = parsed.data;
			abortSignal?.throwIfAborted();
			try {
				switch (input.action) {
					case "new": {
						const { row, note } = await deps.desktops.allocate(
							input.name,
							input.image === undefined ? {} : { image: input.image },
						);
						return { desktop: view(row), ...(note !== undefined ? { note } : {}) };
					}
					case "list":
						return { desktops: deps.desktops.list().map(view) };
					case "shot": {
						const shot = await gatedCapture(
							{ ...deps, desktop: input.name },
							() => deps.desktops.screenshot(input.name),
							discardFrame,
						);
						if ("error" in shot) return shot;
						return {
							observation_id: shot.id,
							path: shot.path,
							...(shot.note !== undefined ? { note: shot.note } : {}),
						};
					}
					case "claim": {
						const row = await deps.desktops.claim(input.name, selfHolder());
						return {
							desktop: view(row),
							...(row.note !== undefined ? { note: row.note } : {}),
						};
					}
					case "release": {
						await deps.desktops.release(input.name, selfHolder());
						return { released: input.name };
					}
					case "handoff": {
						await deps.desktops.handoff(input.name, selfHolder(), targetHolderOf(input.to_holder));
						return { handed_off: input.name, to: input.to_holder };
					}
					case "reserve": {
						await deps.desktops.reserve(input.name, input.reserved);
						return { name: input.name, reserved: input.reserved };
					}
					case "network": {
						await deps.desktops.setNetwork(
							input.name,
							input.enabled,
							abortSignal === undefined ? undefined : { abortSignal },
						);
						return {
							name: input.name,
							enabled: input.enabled,
							...(input.enabled
								? {
										warning:
											"network on — the desktop can now reach the internet AND the operator's LAN/tailnet",
									}
								: {}),
						};
					}
					case "import": {
						const stage = await mkdtemp(join(tmpdir(), "goblin-desk-imp-"));
						try {
							abortSignal?.throwIfAborted();
							const resolved = readImport(deps.workspace, input.from);
							if ("error" in resolved) return { error: `import ${resolved.error}` };
							const staged = join(stage, basename(resolved.path));
							await writeFile(staged, resolved.data);
							abortSignal?.throwIfAborted();
							const { note } = await deps.desktops.cpIn(
								input.name,
								staged,
								input.to,
								abortSignal === undefined ? undefined : { abortSignal },
							);
							return {
								imported: input.to,
								bytes: resolved.data.byteLength,
								...(note !== undefined ? { note } : {}),
							};
						} finally {
							await rm(stage, { recursive: true, force: true });
						}
					}
					case "export": {
						const rel = input.to ?? join("desktop-out", basename(input.from));
						if (isAbsolute(rel)) {
							return {
								error: `export destination must be workspace-relative, got absolute: ${rel}`,
							};
						}
						if (POOL_CAPTURE_FILE.test(basename(input.from))) {
							return { error: "export refused: that is a desktop capture file. Use shot instead." };
						}
						const file = await gatedCapture({ ...deps, desktop: input.name }, () =>
							deps.desktops.catFile(
								input.name,
								input.from,
								abortSignal === undefined ? undefined : { abortSignal },
							),
						);
						if ("error" in file) return file;
						const { data, note } = file;
						abortSignal?.throwIfAborted();
						const out = exportBytes(deps.workspace, dirname(rel), basename(rel), data);
						if ("error" in out) return { error: `export ${out.error}` };
						return {
							exported: out.rel,
							bytes: data.byteLength,
							...(note !== undefined ? { note } : {}),
						};
					}
					case "destroy": {
						await deps.desktops.destroy(
							input.name,
							selfHolder(),
							abortSignal === undefined ? undefined : { abortSignal },
						);
						return { destroyed: input.name };
					}
				}
			} catch (err) {
				if (err instanceof DesktopLeaseError) return { error: err.message };
				if (err instanceof BoundaryError) {
					return { error: `${err.kind} ${err.boundary} error${err.kind === "transient" ? " (retry may succeed)" : ""}: ${err.message}` };
				}
				throw err;
			}
		},
	});
};
