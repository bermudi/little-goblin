import { z } from "zod";

const paramsSchema = z.looseObject({
	id: z.string().optional(),
	q: z.string().optional(),
	startHistoryId: z.string().optional(),
});

interface FixtureMessage {
	id: string;
	threadId: string;
	historyId: number;
	from: string;
	subject: string;
	snippet: string;
	date: string;
}

export interface GwsReply {
	code: number;
	stdout: string;
	stderr: string;
}

const ok = (body: unknown): GwsReply => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });
const notFound = (): GwsReply => ({
	code: 1,
	stdout: JSON.stringify({ error: { code: 404, message: "Requested entity was not found." } }),
	stderr: "",
});

export function makeFakeGmailApi(onEvent: (event: string) => void = () => {}) {
	const messages: FixtureMessage[] = [];
	let head = 1000;

	function matches(message: FixtureMessage, query: string): boolean {
		return query.split(/\s+/).filter((term) => term !== "").every((term) => {
			const [field, ...rest] = term.split(":");
			const value = rest.join(":").toLowerCase();
			if (field === "from") return message.from.toLowerCase().includes(value);
			if (field === "subject") return message.subject.toLowerCase().includes(value);
			if (field === "is" || field === "in" || field === "label") return true;
			return `${message.from} ${message.subject} ${message.snippet}`.toLowerCase().includes(term.toLowerCase());
		});
	}

	return {
		add(from: string, subject: string, snippet: string): FixtureMessage {
			head += 1;
			const message = {
				id: `fixture-msg-${head}`,
				threadId: `fixture-thread-${head}`,
				historyId: head,
				from,
				subject,
				snippet,
				date: new Date().toUTCString(),
			};
			messages.push(message);
			onEvent(`gmail-api add ${message.id}`);
			return message;
		},
		list: () => ({ historyId: String(head), messages }),
		gws(args: string[]): GwsReply {
			const at = args.indexOf("--params");
			const parsed = paramsSchema.safeParse(at === -1 ? {} : JSON.parse(args[at + 1] ?? "{}"));
			if (!parsed.success) return { code: 2, stdout: "", stderr: "fake gws: bad --params" };
			const params = parsed.data;
			const action = args.slice(1, 4).join(" ").replace(/ --params$/, "");
			onEvent(`gmail-api ${action}`);
			if (args[0] !== "gmail" || args[1] !== "users") {
				return { code: 2, stdout: "", stderr: `fake gws: unsupported command ${args.join(" ")}` };
			}
			if (args[2] === "getProfile") return ok({ emailAddress: "fixture@example.test", historyId: String(head) });
			if (args[2] === "history" && args[3] === "list") {
				const after = Number(params.startHistoryId ?? "0");
				const history = messages
					.filter((m) => m.historyId > after)
					.map((m) => ({ id: String(m.historyId), messagesAdded: [{ message: { id: m.id, threadId: m.threadId } }] }));
				return ok({ historyId: String(head), ...(history.length > 0 ? { history } : {}) });
			}
			if (args[2] === "messages" && args[3] === "list") {
				const hits = messages.filter((m) => matches(m, params.q ?? "")).reverse().slice(0, 50);
				return ok({ ...(hits.length > 0 ? { messages: hits.map((m) => ({ id: m.id, threadId: m.threadId })) } : {}), resultSizeEstimate: hits.length });
			}
			if (args[2] === "messages" && args[3] === "get") {
				const found = messages.find((m) => m.id === params.id);
				if (found === undefined) return notFound();
				return ok({
					id: found.id,
					threadId: found.threadId,
					snippet: found.snippet,
					payload: {
						headers: [
							{ name: "From", value: found.from },
							{ name: "Subject", value: found.subject },
							{ name: "Date", value: found.date },
							{ name: "Message-ID", value: `<${found.id}@fixture.example.test>` },
						],
					},
				});
			}
			return { code: 2, stdout: "", stderr: `fake gws: unsupported command ${args.join(" ")}` };
		},
	};
}
