import { z } from "zod";
import { SHAPE_ID } from "../shapes.ts";
import type { ShapeSummary } from "../shapes.ts";
import { NO_STORE, parsedJson } from "./app-shared.ts";
import type { AppChannelDeps } from "./app-shared.ts";
import type {
	AppShapeItem,
	AppShapeRemovedResponse,
	AppShapeResponse,
	AppShapeSavedResponse,
	AppShapesResponse,
} from "./app-wire.ts";
import { versionedJson } from "./live-version.ts";
import { fail } from "./operator-http.ts";

type ShapeDeps = Pick<AppChannelDeps, "shapes">;

const ROUTE = new RegExp(`^/api/app/shapes(?:/(${SHAPE_ID})(/saved)?)?$`);
const savedBody = z.object({
	saved: z.record(z.string().min(1).max(200), z.unknown()),
	createdAt: z.string().min(1),
	screen: z.string().min(1).max(100),
	seq: z.number().int().positive(),
}).strict();

function itemOf(shape: ShapeSummary): AppShapeItem {
	return {
		id: shape.id,
		name: shape.name,
		version: shape.version,
		savedVersion: shape.savedVersion,
		createdAt: shape.createdAt,
		updatedAt: shape.updatedAt,
	};
}

export function shapesBody(deps: ShapeDeps): AppShapesResponse | null {
	return deps.shapes === undefined ? null : { shapes: deps.shapes.list().map(itemOf) };
}

export async function handleShapeRoutes(req: Request, url: URL, deps: ShapeDeps): Promise<Response | null> {
	const match = ROUTE.exec(url.pathname);
	if (match === null) return null;
	const { shapes } = deps;
	if (shapes === undefined) return fail("shapes are not wired", 503);
	const id = match[1];
	if (id === undefined) {
		if (req.method !== "GET") return fail("use GET to list shapes", 405);
		return versionedJson(shapesBody(deps));
	}
	const gone = () => fail("That screen no longer exists.", 404);
	if (match[2] !== undefined) {
		if (req.method !== "PATCH") return fail("use PATCH to save to a shape", 405);
		const body = await parsedJson(req, savedBody);
		if (body instanceof Response) return body;
		const result = shapes.save(id, body.saved, body.createdAt, { screen: body.screen, seq: body.seq });
		if ("error" in result) return result.code === "missing" ? gone() : fail(result.error, 413);
		const answer: AppShapeSavedResponse = { savedVersion: result.shape.savedVersion };
		return Response.json(answer, { headers: NO_STORE });
	}
	if (req.method === "DELETE") {
		const createdAt = url.searchParams.get("createdAt");
		if (createdAt === null || createdAt === "") return fail("createdAt is required", 400);
		if (!shapes.remove(id, createdAt)) return gone();
		const answer: AppShapeRemovedResponse = { removed: id };
		return Response.json(answer, { headers: NO_STORE });
	}
	if (req.method !== "GET") return fail("use GET or DELETE on a shape", 405);
	const shape = shapes.get(id);
	if (shape === null) return gone();
	const answer: AppShapeResponse = {
		...itemOf(shape),
		page: shape.page,
		pageVersion: shape.pageVersion,
		data: shape.data,
		saved: shape.saved,
		images: Object.fromEntries(
			Object.entries(shapes.images(id)).map(([key, image]) => [
				key,
				`data:${image.mediaType};base64,${Buffer.from(image.data).toString("base64")}`,
			]),
		),
	};
	return Response.json(answer, { headers: NO_STORE });
}
