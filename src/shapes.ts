import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { BotId } from "./bots.ts";
import { log } from "./log.ts";

export const SHAPE_ID = "[a-z0-9][a-z0-9-]{0,39}";
export const SHAPE_NAME_MAX_CHARS = 60;
export const SHAPE_PAGE_MAX_BYTES = 512 * 1024;
export const SHAPE_DATA_MAX_BYTES = 256 * 1024;
export const SHAPE_SAVED_MAX_BYTES = 128 * 1024;
export const SHAPE_IMAGE_MAX_BYTES = 1024 * 1024;
export const SHAPE_IMAGES_MAX_BYTES = 6 * 1024 * 1024;
export const SHAPES_MAX = 50;

export type ShapeValues = Record<string, unknown>;

export interface ShapeSummary {
	id: string;
	name: string;
	owner: string;
	version: number;
	savedVersion: number;
	createdAt: string;
	updatedAt: string;
}

export interface Shape extends ShapeSummary {
	page: string;
	pageVersion: number;
	data: ShapeValues;
	saved: ShapeValues;
	origins: string[];
}

export interface ShapeImage {
	mediaType: string;
	data: Uint8Array;
}

export interface ShapeChange {
	name?: string | undefined;
	page?: string | undefined;
	data?: ShapeValues | undefined;
	images?: Record<string, ShapeImage | null> | undefined;
	forget?: readonly string[] | undefined;
	origins?: readonly string[] | undefined;
}

export type ShapeResult = { shape: ShapeSummary } | { error: string; code: "exists" | "missing" | "refused" };

const valuesSchema = z.record(z.string(), z.unknown());
const summarySchema = z.object({
	id: z.string(),
	name: z.string(),
	owner: z.string(),
	version: z.number(),
	saved_version: z.number(),
	created_at: z.string(),
	updated_at: z.string(),
});
const rowSchema = summarySchema.extend({
	page: z.string(),
	page_version: z.number(),
	data: z.string(),
	saved: z.string(),
	outside_origins: z.string(),
});
const originsSchema = z.array(z.string());
const imageSchema = z.object({ key: z.string(), media_type: z.string(), data: z.instanceof(Uint8Array) });

const SUMMARY_COLUMNS = "id, name, owner, version, saved_version, created_at, updated_at";

function parseSummary(row: unknown): ShapeSummary {
	const r = summarySchema.parse(row);
	return {
		id: r.id,
		name: r.name,
		owner: r.owner,
		version: r.version,
		savedVersion: r.saved_version,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
	};
}

function parseShape(row: unknown): Shape {
	const r = rowSchema.parse(row);
	return {
		...parseSummary(r),
		page: r.page,
		pageVersion: r.page_version,
		data: valuesSchema.parse(JSON.parse(r.data)),
		saved: valuesSchema.parse(JSON.parse(r.saved)),
		origins: originsSchema.parse(JSON.parse(r.outside_origins)),
	};
}

function merged(before: ShapeValues, patch: ShapeValues): ShapeValues {
	const next = new Map(Object.entries(before));
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) next.delete(key);
		else next.set(key, value);
	}
	return Object.fromEntries(next);
}

const kib = (bytes: number) => `${Math.round(bytes / 1024)} KiB`;

function tooBig(what: string, text: string, max: number): string | null {
	const size = Buffer.byteLength(text);
	return size > max ? `${what} is ${kib(size)}; the limit is ${kib(max)}` : null;
}

export interface ShapeSaveOrder {
	screen: string;
	seq: number;
}

export type ShapeSaveResult =
	| { shape: ShapeSummary; tooBig: string | null }
	| { error: string; code: "missing" };

export interface Shapes {
	list(): ShapeSummary[];
	get(id: string): Shape | null;
	images(id: string): Record<string, ShapeImage>;
	create(input: { id: string; owner: BotId; name: string; page: string } & Pick<ShapeChange, "data" | "images" | "origins">): ShapeResult;
	update(id: string, change: ShapeChange): ShapeResult;
	save(id: string, saves: ShapeValues[], createdAt: string, order: ShapeSaveOrder): ShapeSaveResult;
	remove(id: string, createdAt: string): boolean;
}

export function makeShapes(db: Database, now: () => Date): Shapes {
	db.run(`CREATE TABLE IF NOT EXISTS shapes (
		id TEXT PRIMARY KEY,
		owner TEXT NOT NULL,
		name TEXT NOT NULL,
		page TEXT NOT NULL,
		page_version INTEGER NOT NULL DEFAULT 1,
		data TEXT NOT NULL DEFAULT '{}',
		version INTEGER NOT NULL DEFAULT 1,
		saved TEXT NOT NULL DEFAULT '{}',
		saved_version INTEGER NOT NULL DEFAULT 0,
		outside_origins TEXT NOT NULL DEFAULT '[]',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS shape_images (
		shape_id TEXT NOT NULL,
		key TEXT NOT NULL,
		media_type TEXT NOT NULL,
		data BLOB NOT NULL,
		PRIMARY KEY (shape_id, key)
	)`);
	const qList = db.query<unknown, []>(`SELECT ${SUMMARY_COLUMNS} FROM shapes ORDER BY updated_at DESC, id`);
	const qGet = db.query<unknown, [string]>("SELECT * FROM shapes WHERE id = ?");
	const qCount = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM shapes");
	const qImages = db.query<unknown, [string]>("SELECT key, media_type, data FROM shape_images WHERE shape_id = ? ORDER BY key");
	const qImageBytes = db.query<{ n: number }, [string]>("SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM shape_images WHERE shape_id = ?");
	const qInsert = db.query<null, [string, string, string, string, string, string, string, string]>(
		"INSERT INTO shapes (id, owner, name, page, data, outside_origins, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const qUpdate = db.query<null, [string, string, number, string, string, number, string, string, string]>(
		`UPDATE shapes SET name = ?, page = ?, page_version = ?, data = ?, saved = ?, saved_version = ?, outside_origins = ?,
			version = version + 1, updated_at = ? WHERE id = ?`,
	);
	const qSave = db.query<null, [string, string]>("UPDATE shapes SET saved = ?, saved_version = saved_version + 1 WHERE id = ?");
	const qPutImage = db.query<null, [string, string, string, Uint8Array]>(
		`INSERT INTO shape_images (shape_id, key, media_type, data) VALUES (?, ?, ?, ?)
			ON CONFLICT (shape_id, key) DO UPDATE SET media_type = excluded.media_type, data = excluded.data`,
	);
	const qDropImage = db.query<null, [string, string]>("DELETE FROM shape_images WHERE shape_id = ? AND key = ?");
	const qDropImages = db.query<null, [string]>("DELETE FROM shape_images WHERE shape_id = ?");
	const qDelete = db.query<null, [string]>("DELETE FROM shapes WHERE id = ?");
	const screenOrders = new Map<string, Map<string, number>>();
	const SCREEN_ORDERS_MAX = 200;
	const SCREEN_KEYS_MAX = 2000;
	const screenKey = (id: string, screen: string) => `${id}\u0000${screen}`;
	const rememberOrder = (id: string, screen: string, keys: string[], seq: number) => {
		const key = screenKey(id, screen);
		const held = screenOrders.get(key);
		if (held !== undefined) screenOrders.delete(key);
		const next = held ?? new Map<string, number>();
		screenOrders.set(key, next);
		for (const k of keys) {
			next.delete(k);
			next.set(k, seq);
		}
		for (const k of next.keys()) {
			if (next.size <= SCREEN_KEYS_MAX) break;
			next.delete(k);
		}
		while (screenOrders.size > SCREEN_ORDERS_MAX) {
			const oldest = screenOrders.keys().next().value;
			if (oldest === undefined) break;
			screenOrders.delete(oldest);
		}
	};

	const get = (id: string): Shape | null => {
		const row = qGet.get(id);
		return row === null ? null : parseShape(row);
	};
	const mustGet = (id: string): Shape => {
		const shape = get(id);
		if (shape === null) throw new Error(`shape ${id} vanished while it was written`);
		return shape;
	};
	const summaryOf = (shape: Shape): ShapeSummary => ({
		id: shape.id,
		name: shape.name,
		owner: shape.owner,
		version: shape.version,
		savedVersion: shape.savedVersion,
		createdAt: shape.createdAt,
		updatedAt: shape.updatedAt,
	});
	const missing = (id: string): { error: string; code: "missing" } => ({ error: `there is no shape "${id}"`, code: "missing" });

	const imageRefusal = (id: string, images: ShapeChange["images"]): string | null => {
		const changes = Object.entries(images ?? {});
		if (changes.length === 0) return null;
		const held = new Map(
			Object.entries(readImages(id)).map(([key, image]) => [key, image.data.byteLength]),
		);
		for (const [key, image] of changes) {
			if (image === null) held.delete(key);
			else if (image.data.byteLength > SHAPE_IMAGE_MAX_BYTES)
				return `picture "${key}" is ${kib(image.data.byteLength)}; the limit is ${kib(SHAPE_IMAGE_MAX_BYTES)} each`;
			else held.set(key, image.data.byteLength);
		}
		const total = [...held.values()].reduce((sum, bytes) => sum + bytes, 0);
		return total > SHAPE_IMAGES_MAX_BYTES
			? `the pictures of this shape would take ${kib(total)}; the limit is ${kib(SHAPE_IMAGES_MAX_BYTES)}. Set old picture keys to null to drop them`
			: null;
	};
	const writeImages = (id: string, images: ShapeChange["images"]) => {
		for (const [key, image] of Object.entries(images ?? {})) {
			if (image === null) qDropImage.run(id, key);
			else qPutImage.run(id, key, image.mediaType, image.data);
		}
	};
	const readImages = (id: string): Record<string, ShapeImage> =>
		Object.fromEntries(qImages.all(id).map((row) => {
			const r = imageSchema.parse(row);
			return [r.key, { mediaType: r.media_type, data: r.data }];
		}));

	const create = db.transaction((input: Parameters<Shapes["create"]>[0]): ShapeResult => {
		if (get(input.id) !== null)
			return { error: `shape "${input.id}" already exists; use update to change it`, code: "exists" };
		if ((qCount.get()?.n ?? 0) >= SHAPES_MAX)
			return { error: `there are already ${SHAPES_MAX} shapes; the operator can delete old ones in the app`, code: "refused" };
		const data = JSON.stringify(merged({}, input.data ?? {}));
		const refusal = tooBig("the page", input.page, SHAPE_PAGE_MAX_BYTES) ??
			tooBig("data", data, SHAPE_DATA_MAX_BYTES) ?? imageRefusal(input.id, input.images);
		if (refusal !== null) return { error: refusal, code: "refused" };
		const at = now().toISOString();
		qInsert.run(input.id, input.owner, input.name, input.page, data, JSON.stringify(input.origins ?? []), at, at);
		writeImages(input.id, input.images);
		return { shape: summaryOf(mustGet(input.id)) };
	});

	const update = db.transaction((id: string, change: ShapeChange): ShapeResult => {
		const before = get(id);
		if (before === null) return missing(id);
		const page = change.page ?? before.page;
		const data = JSON.stringify(merged(before.data, change.data ?? {}));
		const refusal = tooBig("the page", page, SHAPE_PAGE_MAX_BYTES) ??
			tooBig("data", data, SHAPE_DATA_MAX_BYTES) ?? imageRefusal(id, change.images);
		if (refusal !== null) return { error: refusal, code: "refused" };
		const forget = (change.forget ?? []).filter((key) => Object.hasOwn(before.saved, key));
		const saved = merged(before.saved, Object.fromEntries(forget.map((key) => [key, null])));
		qUpdate.run(
			change.name ?? before.name,
			page,
			before.pageVersion + (page === before.page ? 0 : 1),
			data,
			JSON.stringify(saved),
			before.savedVersion + (forget.length === 0 ? 0 : 1),
			JSON.stringify([...new Set([...before.origins, ...(change.origins ?? [])])].slice(0, 50)),
			now().toISOString(),
			id,
		);
		writeImages(id, change.images);
		return { shape: summaryOf(mustGet(id)) };
	});

	const save = db.transaction((id: string, saves: ShapeValues[], createdAt: string, order: ShapeSaveOrder): ShapeSaveResult => {
		const before = get(id);
		if (before === null || before.createdAt !== createdAt) return missing(id);
		const known = screenOrders.get(screenKey(id, order.screen));
		const current = saves
			.map((patch) => Object.fromEntries(Object.entries(patch).filter(([key]) => order.seq >= (known?.get(key) ?? 0))))
			.filter((patch) => Object.keys(patch).length > 0);
		if (current.length === 0) return { shape: summaryOf(before), tooBig: null };
		const refusalOf = (saved: ShapeValues) =>
			tooBig("what this shape saved", JSON.stringify(saved), SHAPE_SAVED_MAX_BYTES);
		let saved = current.reduce(merged, before.saved);
		let applied = current;
		let refusal = refusalOf(saved);
		if (refusal !== null) {
			saved = before.saved;
			applied = [];
			for (const patch of current) {
				const next = merged(saved, patch);
				const refused = refusalOf(next);
				if (refused !== null) {
					refusal = refused;
					continue;
				}
				saved = next;
				applied.push(patch);
			}
		}
		if (applied.length === 0) return { shape: summaryOf(before), tooBig: refusal };
		qSave.run(JSON.stringify(saved), id);
		rememberOrder(id, order.screen, applied.flatMap((patch) => Object.keys(patch)), order.seq);
		return { shape: summaryOf(mustGet(id)), tooBig: refusal };
	});

	const remove = db.transaction((id: string, createdAt: string): boolean => {
		const before = get(id);
		if (before === null || before.createdAt !== createdAt) return false;
		qDropImages.run(id);
		qDelete.run(id);
		const prefix = `${id}\u0000`;
		for (const key of [...screenOrders.keys()]) {
			if (key.startsWith(prefix)) screenOrders.delete(key);
		}
		return true;
	});

	const logged = (what: string, id: string, result: ShapeResult): ShapeResult => {
		if ("error" in result) log.warn(`shape ${what} refused`, { shape: id, code: result.code, reason: result.error });
		else {
			log.info(`shape ${what}`, {
				shape: id,
				version: result.shape.version,
				savedVersion: result.shape.savedVersion,
				imageBytes: qImageBytes.get(id)?.n ?? 0,
			});
		}
		return result;
	};

	return {
		list: () => qList.all().map(parseSummary),
		get,
		images: readImages,
		create: (input) => logged("created", input.id, create.immediate(input)),
		update: (id, change) => logged("updated", id, update.immediate(id, change)),
		save(id, saves, createdAt, order) {
			const result = save.immediate(id, saves, createdAt, order);
			logged("saved", id, result);
			if ("tooBig" in result && result.tooBig !== null) log.warn("shape save too big", { shape: id, reason: result.tooBig });
			return result;
		},
		remove(id, createdAt) {
			const removed = remove.immediate(id, createdAt);
			if (removed) log.info("shape removed", { shape: id });
			return removed;
		},
	};
}
