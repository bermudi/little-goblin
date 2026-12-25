import { z } from "zod";
import { log } from "../log.ts";
import { PROPOSAL_CHARTER_MAX } from "../program-proposals.ts";
import type { ProgramOpResult } from "../program-ops.ts";
import { LATENESS_NEEDS_CRON } from "../programs.ts";
import type { Program } from "../programs.ts";
import { jsonBodyRefusal, NO_STORE } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import type { AppProgramMutationResponse, AppProgramView } from "./app-wire.ts";
import { forPerson, refusalText } from "./refusal-words.ts";

const patchBody = z
	.object({
		name: z.string().min(1).max(100, forPerson("A program name can be at most 100 characters.")).optional(),
		charter: z.string().min(1).max(PROPOSAL_CHARTER_MAX, forPerson(`Instructions can be at most ${PROPOSAL_CHARTER_MAX.toLocaleString("en-US")} characters.`)).optional(),
		cron: z.string().min(1).nullable().optional(),
		maxLatenessMinutes: z
			.number()
			.int()
			.positive()
			.max(Number.MAX_SAFE_INTEGER)
			.nullable()
			.optional(),
		mailFilter: z.string().min(1).max(500, forPerson("A mail filter can be at most 500 characters.")).nullable().optional(),
		runMode: z.enum(["chat", "fresh"]).optional(),
	})
	.strict();

const hookBody = z.object({ op: z.enum(["enable", "rotate", "disable"]) }).strict();

function programUnavailable(): Response {
	return Response.json(
		{ error: "program operations are not configured" },
		{ status: 503, headers: NO_STORE },
	);
}

async function parsedJson<T>(req: Request, schema: z.ZodType<T>): Promise<T | Response> {
	const refusedJson = jsonBodyRefusal(req);
	if (refusedJson !== null) return refusedJson;
	let json: unknown;
	try {
		json = await req.json();
	} catch {
		return Response.json({ error: "bad json" }, { status: 400, headers: NO_STORE });
	}
	const parsed = schema.safeParse(json);
	if (!parsed.success) {
		return Response.json(
			{ error: refusalText(parsed.error) },
			{ status: 422, headers: NO_STORE },
		);
	}
	return parsed.data;
}

function programView(program: Program): AppProgramView {
	return {
		id: program.id,
		name: program.name,
		charter: program.charter,
		cron: program.cron,
		maxLatenessMinutes: program.maxLatenessMinutes,
		hasHook: program.hookHash !== null,
		mailFilter: program.mailFilter,
		enabled: program.enabled,
		target: program.target,
		lastRun: program.lastRun,
		nextRun: program.nextRun,
		lastSkippedAt: program.lastSkippedAt,
		lastSkipReason: program.lastSkipReason,
	};
}

function resultResponse(result: ProgramOpResult): Response {
	switch (result.kind) {
		case "program": {
			const body: AppProgramMutationResponse = {
				status: "updated",
				message: `program "${result.program.name}" updated`,
				program: programView(result.program),
			};
			return Response.json(body, { headers: NO_STORE });
		}
		case "deleted": {
			const body: AppProgramMutationResponse = {
				status: "deleted",
				message: `program #${result.id} deleted`,
			};
			return Response.json(body, { headers: NO_STORE });
		}
		case "proposal": {
			const body: AppProgramMutationResponse = {
				status: "proposal",
				message: result.posted
					? `proposal #${result.proposal.id} is pending approval`
					: `proposal #${result.proposal.id} is waiting for your approval — its card could not be posted in the chat. Nothing changes until you approve it under Pending approvals.`,
				proposalId: result.proposal.id,
			};
			return Response.json(body, { headers: NO_STORE });
		}
		case "rotated": {
			const body: AppProgramMutationResponse = {
				status: "rotated",
				message: "webhook rotated — copy the URL now; it is shown once",
				hookUrl: result.url,
			};
			return Response.json(body, { headers: NO_STORE });
		}
		case "error": {
			const status = result.message.startsWith("no program") ? 404 : 422;
			const said = result.message === LATENESS_NEEDS_CRON ? "max lateness needs a cron schedule — clear max lateness too" : result.message;
			const body: AppProgramMutationResponse = {
				status: "error",
				message: status === 404 ? "That program was already deleted." : said,
			};
			return Response.json(body, { status, headers: NO_STORE });
		}
	}
}

export async function handleProgramRoutes(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
): Promise<Response | null> {
	const match = url.pathname.match(/^\/api\/app\/programs\/(\d+)(\/toggle|\/hook)?$/);
	if (match === null) return null;
	const ops = deps.programOps;
	if (ops === undefined) return programUnavailable();
	const id = Number(match[1]);
	const action = match[2] ?? "";

	if (req.method === "GET" && action === "") {
		const program = ops.get(id);
		if (program === null) {
			return Response.json({ error: `no program ${id}` }, { status: 404, headers: NO_STORE });
		}
		return Response.json(programView(program), { headers: NO_STORE });
	}

	if (req.method === "DELETE" && action === "") return resultResponse(ops.remove(id));
	if (req.method === "POST" && action === "/toggle") return resultResponse(ops.toggle(id));

	if (req.method === "PATCH" && action === "") {
		const current = ops.get(id);
		if (current === null) {
			return resultResponse({ kind: "error", message: `no program ${id}` });
		}
		const body = await parsedJson(req, patchBody);
		if (body instanceof Response) return body;
		return resultResponse(await ops.update(id, body, { target: current.target }));
	}

	if (req.method === "POST" && action === "/hook") {
		const current = ops.get(id);
		if (current === null) {
			return resultResponse({ kind: "error", message: `no program ${id}` });
		}
		const body = await parsedJson(req, hookBody);
		if (body instanceof Response) return body;
		return resultResponse(await ops.hook(id, body.op, { target: current.target }));
	}

	return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
}
