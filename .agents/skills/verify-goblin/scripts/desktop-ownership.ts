import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { containerNameForDesktop } from "../../../../src/desktops.ts";

export type DesktopOrigin = "created" | "recreated" | "adopted" | "unknown";

export interface DesktopRowLike {
	name: string;
	container: string;
	image: string;
	boot_gen: string | null;
	created_at: number;
}

export interface ContainerLike {
	name: string;
	image: string;
	labels: Record<string, string>;
	created: string;
	running: boolean;
	startedAt: string;
}

const DEFAULT_IMAGE = "localhost/goblin-desktop:2";
const PREDATES_TOLERANCE_MS = 300_000;

const instanceStateSchema = z.object({
	name: z.string(),
	home: z.string(),
});

const desktopRowSchema = z.object({
	name: z.string(),
	container: z.string(),
	image: z.string(),
	boot_gen: z.string().nullable(),
	created_at: z.number(),
});

const logLineSchema = z.object({
	msg: z.string(),
	desktop: z.string().optional(),
	container: z.string().optional(),
});

const inspectSchema = z.array(z.object({
	Name: z.string(),
	Created: z.string(),
	Config: z.object({
		Image: z.string(),
		Labels: z.record(z.string(), z.string()).nullable().optional(),
	}).passthrough(),
	State: z.object({
		Running: z.boolean(),
		StartedAt: z.string().optional(),
	}).passthrough(),
}).passthrough());

function configuredImage(home: string): string {
	const configPath = join(home, "goblin.json5");
	if (!existsSync(configPath)) throw new Error(`throwaway home ${home} has no goblin.json5`);
	const text = readFileSync(configPath, "utf8");
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const desktops = (parsed as Record<string, unknown>)["desktops"];
			if (typeof desktops === "object" && desktops !== null && !Array.isArray(desktops)) {
				const image = (desktops as Record<string, unknown>)["image"];
				if (typeof image === "string" && image !== "") return image;
			}
			return DEFAULT_IMAGE;
		}
	} catch {
		const match = /"desktops"\s*:\s*\{[^}]*"image"\s*:\s*"([^"]+)"/.exec(text);
		if (match?.[1] !== undefined) return match[1];
	}
	return DEFAULT_IMAGE;
}

export function resolveThrowawayHome(
	instance: string,
	scratchRoot: string = join(tmpdir(), "goblin-verify"),
): { home: string; configImage: string } {
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(instance)) {
		throw new Error(`bad instance name: ${instance}`);
	}
	const home = resolve(join(scratchRoot, instance));
	const statePath = join(home, "instance.json");
	if (!existsSync(statePath)) {
		throw new Error(`no throwaway instance named ${instance} at ${statePath} — refusing to touch any desktop`);
	}
	let parsed: z.infer<typeof instanceStateSchema>;
	try {
		parsed = instanceStateSchema.parse(JSON.parse(readFileSync(statePath, "utf8")) as unknown);
	} catch (error) {
		throw new Error(`throwaway instance ${instance} state at ${statePath} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (parsed.name !== instance || resolve(parsed.home) !== home) {
		throw new Error(
			`throwaway instance ${instance} state points at ${resolve(parsed.home)} instead of ${home} — refusing to touch any desktop`,
		);
	}
	if (home === resolve(join(homedir(), "goblin"))) {
		throw new Error(`throwaway instance ${instance} home is the real goblin home — refusing to touch any desktop`);
	}
	return { home, configImage: configuredImage(home) };
}

export function readDesktopRow(home: string, desktop: string): DesktopRowLike | null {
	const dbPath = join(home, "state", "goblin.sqlite");
	if (!existsSync(dbPath)) {
		throw new Error(`throwaway home ${home} has no state/goblin.sqlite — refusing to touch desktop ${desktop}`);
	}
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.query("SELECT name, container, image, boot_gen, created_at FROM desktops WHERE name = ?").get(desktop) as unknown;
		if (row === null || row === undefined) return null;
		return desktopRowSchema.parse(row);
	} catch (error) {
		throw new Error(`could not read desktop ${desktop} from throwaway database ${dbPath}: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		db.close();
	}
}

export function inspectContainer(container: string): ContainerLike {
	const result = Bun.spawnSync(["podman", "inspect", container], { stdout: "pipe", stderr: "pipe", env: process.env });
	const stdout = result.stdout.toString();
	const stderr = result.stderr.toString().trim();
	if (result.exitCode !== 0) {
		throw new Error(`container ${container} cannot be inspected (${stderr.slice(0, 300) || stdout.trim().slice(0, 300)})`);
	}
	let parsed: z.infer<typeof inspectSchema>;
	try {
		parsed = inspectSchema.parse(JSON.parse(stdout) as unknown);
	} catch (error) {
		throw new Error(`container ${container} inspect output is unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const first = parsed[0];
	if (first === undefined) throw new Error(`container ${container} does not exist`);
	return {
		name: first.Name.replace(/^\//, ""),
		image: first.Config.Image,
		labels: first.Config.Labels ?? {},
		created: first.Created,
		running: first.State.Running,
		startedAt: first.State.StartedAt ?? "",
	};
}

export function readDesktopOrigin(home: string, desktop: string, container: string): DesktopOrigin {
	const logPath = join(home, "state", "goblin.log");
	if (!existsSync(logPath)) return "unknown";
	let origin: DesktopOrigin = "unknown";
	for (const line of readFileSync(logPath, "utf8").split("\n")) {
		if (line.trim() === "") continue;
		let parsed: z.infer<typeof logLineSchema>;
		try {
			parsed = logLineSchema.parse(JSON.parse(line) as unknown);
		} catch {
			continue;
		}
		if (parsed.desktop !== desktop || parsed.container !== container) continue;
		if (parsed.msg === "desktop created") origin = "created";
		else if (parsed.msg === "desktop recreated") origin = "recreated";
		else if (parsed.msg === "desktop adopted on allocate" || parsed.msg === "desktop adopted" || parsed.msg === "desktop adopted and started") origin = "adopted";
	}
	return origin;
}

export function verifyThrowawayDesktop(input: {
	desktop: string;
	configImage: string;
	row: DesktopRowLike | null;
	inspect: ContainerLike;
	origin: DesktopOrigin;
}): void {
	const { desktop, configImage, row, inspect, origin } = input;
	const container = containerNameForDesktop(desktop);
	const refuse = (reason: string): never => {
		throw new Error(`refusing to touch desktop ${desktop}: ${reason}`);
	};
	if (row === null) refuse(`throwaway instance has no desktop row for ${desktop} — allocate it there first`);
	if (row.container !== container) refuse(`throwaway row names container ${row.container}, not ${container}`);
	if (inspect.name !== container) refuse(`container ${inspect.name} is not ${container}`);
	if (inspect.labels["goblin.desktop"] !== "1" || inspect.labels["goblin.desktop.name"] !== desktop) {
		refuse(`container ${container} lacks the goblin desktop labels for ${desktop}`);
	}
	if (!inspect.running) refuse(`container ${container} is not running`);
	if (row.image !== configImage || inspect.image !== configImage) {
		refuse(
			`container ${container} was not created from the throwaway instance image ${configImage} (row image ${row.image}, container image ${inspect.image}) — a pre-existing container must not be adopted`,
		);
	}
	const createdMs = Date.parse(inspect.created);
	if (Number.isFinite(createdMs) && createdMs < row.created_at - PREDATES_TOLERANCE_MS) {
		refuse(`container ${container} created ${inspect.created} predates the throwaway desktop row — a pre-existing container must not be adopted`);
	}
	if (row.boot_gen !== null && row.boot_gen !== "" && row.boot_gen !== inspect.startedAt) {
		refuse(`container ${container} boot ${inspect.startedAt} does not match the throwaway row boot ${row.boot_gen}`);
	}
	if (origin === "adopted") {
		refuse(`container ${container} was adopted by the throwaway instance, not created by it — a pre-existing container must not be adopted`);
	}
	if (origin === "unknown") {
		refuse(`throwaway log has no desktop created record for ${container} — refusing to touch an unrecorded container`);
	}
}

export function requireThrowawayDesktop(
	instance: string,
	desktop: string,
	scratchRoot?: string,
): string {
	const { home, configImage } = resolveThrowawayHome(instance, scratchRoot);
	const row = readDesktopRow(home, desktop);
	const container = containerNameForDesktop(desktop);
	const inspect = inspectContainer(container);
	const origin = readDesktopOrigin(home, desktop, container);
	verifyThrowawayDesktop({ desktop, configImage, row, inspect, origin });
	return container;
}
