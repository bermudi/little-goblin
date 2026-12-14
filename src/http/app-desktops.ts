import { z } from "zod";
import { BoundaryError } from "../boundary-error.ts";
import { appIdSchema } from "../conversation-address.ts";
import { DesktopLeaseError } from "../desktops.ts";
import { leaseHeldBy, leaseLive } from '../desktops-store.ts';
import type { DesktopRow, LeaseHolder } from '../desktops-store.ts';
import { log } from "../log.ts";
import type { AppDesktopController, AppDesktopTicket, AppDesktopView } from "./app-wire.ts";
import { NO_STORE, parsedJson } from './app-shared.ts';
import type { AppDesktopsDeps } from './app-shared.ts';
import { desktopNameOf } from "./desktop-streams.ts";
import { matchGroup } from "../match-group.ts";

const OPERATOR: LeaseHolder = { kind: "operator" };
const ROUTE_RE = /^\/api\/app\/desktops\/([^/]+)(\/control|\/ticket)?$/;

const controlSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("take") }),
	z.object({ action: z.literal("return"), child: z.string().min(1).optional() }),
]);
const ticketSchema = z.object({ mode: z.enum(["view", "control"]) });

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: NO_STORE });
}

function childIdOf(raw: string | null | undefined): string | null {
	if (raw === null || raw === undefined || !raw.startsWith("app/")) return null;
	return appIdSchema.safeParse(raw.slice("app/".length)).success ? raw : null;
}

function controllerOf(row: DesktopRow, now: number): AppDesktopController {
	if (!leaseLive(row, now)) return null;
	return row.leaseKind === "operator" ? "operator" : "agent";
}

function viewOf(deps: AppDesktopsDeps, row: DesktopRow, childId: string | null, now: number): AppDesktopView {
	const child = childId === null ? null : deps.children.get(childId);
	return {
		name: row.name,
		controller: controllerOf(row, now),
		child:
			child !== null && child.desktop === row.name
				? { id: child.conversationId, status: child.status }
				: null,
	};
}

function desktopFailure(desktop: string, op: string, err: unknown): Response {
	if (err instanceof DesktopLeaseError) return json({ error: err.message }, 409);
	if (err instanceof BoundaryError) {
		log.warn("app desktop route failed", err, { desktop, op });
		const status = err.kind === "missing" ? 404 : err.kind === "transient" ? 503 : 502;
		return json({ error: err.message }, status);
	}
	throw err;
}

function returnNotice(desktop: string, childId: string, status: string): string {
	return [
		`[desktop ${desktop}] The operator took control of desktop ${desktop} in the app and has handed it back.`,
		`Computer child ${childId} is ${status}. The screen may have changed, so the child must observe it fresh.`,
		`If its task is not finished, continue it with the agent tool's send verb (id ${childId}).`,
	].join("\n");
}

export async function handleDesktopsRoute(
	req: Request,
	url: URL,
	deps: AppDesktopsDeps | undefined,
): Promise<Response | null> {
	const match = ROUTE_RE.exec(url.pathname);
	if (match === null) return null;
	if (deps === undefined) return json({ error: "desktops are not configured" }, 503);
	const name = desktopNameOf(matchGroup(match, 1));
	if (name === null) return json({ error: "no such desktop" }, 404);
	const tail = match[2];
	const now = deps.now().getTime();

	if (tail === undefined) {
		if (req.method !== "GET") return json({ error: "method" }, 405);
		const row = deps.pool.get(name);
		if (row === null) return json({ error: "no such desktop" }, 404);
		return json(viewOf(deps, row, childIdOf(url.searchParams.get("child")), now) satisfies AppDesktopView);
	}

	if (req.method !== "POST") return json({ error: "method" }, 405);

	if (tail === "/ticket") {
		const body = await parsedJson(req, ticketSchema);
		if (body instanceof Response) return body;
		const row = deps.pool.get(name);
		if (row === null) return json({ error: "no such desktop" }, 404);
		if (body.mode === "control" && !leaseHeldBy(row, OPERATOR, now)) {
			log.warn("desktop control ticket refused — operator does not hold the lease", { desktop: name });
			return json({ error: "Take control of the desktop first." }, 409);
		}
		return json({ ticket: deps.streams.mint(name, body.mode) } satisfies AppDesktopTicket);
	}

	const body = await parsedJson(req, controlSchema);
	if (body instanceof Response) return body;
	if (body.action === "take") {
		try {
			const row = await deps.pool.takeControl(name, now);
			log.info("app desktop control taken", { desktop: name });
			return json(viewOf(deps, row, null, now) satisfies AppDesktopView);
		} catch (err) {
			return desktopFailure(name, "take", err);
		}
	}

	deps.streams.closeControl(name, "Control handed back to Goblin.");
	const before = deps.pool.get(name);
	if (before === null) return json({ error: "no such desktop" }, 404);
	const childId = childIdOf(body.child);
	if (before.leaseKind !== "operator") {
		return json(viewOf(deps, before, childId, now) satisfies AppDesktopView);
	}
	if (leaseHeldBy(before, OPERATOR, now)) {
		try {
			await deps.pool.release(name, OPERATOR);
		} catch (err) {
			return desktopFailure(name, "return", err);
		}
	}
	log.info("app desktop control returned", { desktop: name, ...(childId === null ? {} : { child: childId }) });
	const child = childId === null ? null : deps.children.get(childId);
	if (child !== null && child.desktop === name && child.parentConversationId !== null) {
		deps.record({
			sourceKey: `desktop-return:${name}:${child.conversationId}:${now}`,
			conversationId: child.parentConversationId,
			kind: "desktop",
			text: returnNotice(name, child.conversationId, child.status),
			facts: { desktop: name, child: child.conversationId, status: child.status },
			origin: "app",
		});
		log.info("desktop return notice recorded", {
			desktop: name,
			child: child.conversationId,
			parent: child.parentConversationId,
		});
	}
	const after = deps.pool.get(name) ?? before;
	return json(viewOf(deps, after, childId, now) satisfies AppDesktopView);
}
