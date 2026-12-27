import { openai } from "@ai-sdk/openai";
import { createProviderDefinedToolFactory } from "@ai-sdk/provider-utils";
import { asSchema, jsonSchema, tool } from 'ai';
import type { TextStreamPart, ToolSet } from 'ai';
import type { ProviderOptions } from "@ai-sdk/provider-utils";
import type { ToolResultOutput } from "../prompt-message.ts";
import { z } from "zod";
import { isDeclared, isHosted } from '../tool.ts';
import type { Tool, ToolOutput, Tools } from '../tool.ts';
import type { ToolDeclaration } from "../agent/tool-declarations.ts";
import { errorMessage, isObject } from "../narrow.ts";
import { TOOL_RESULTS } from "../tool-results.ts";
import type { ResultRenderer } from "../tool-results.ts";

const storedToolSchema = z.object({
	name: z.string().min(1),
	type: z.enum(["function", "provider"]).optional(),
	description: z.string().optional(),
	id: z.templateLiteral([z.string().regex(/[^.]+/), ".", z.string()]).optional(),
	args: z.record(z.string(), z.unknown()).optional(),
	inputSchema: z.record(z.string(), z.unknown()),
	providerOptions: z.record(z.string(), z.record(z.string(), z.json())).optional(),
	isProviderExecuted: z.boolean().optional(),
	modelOutput: z.boolean().optional(),
}).strict();
const storedToolsSchema = z.array(storedToolSchema);

export type SDKToolSet = ToolSet;

export async function persistableToolSet(
	tools: Tools,
): Promise<{ tools: ToolSet; json: string } | { unpersistable: string }> {
	const sdkTools = toToolSet(tools);
	const persisted: z.infer<typeof storedToolSchema>[] = [];
	for (const [name, definition] of Object.entries(sdkTools)) {
		if (definition.type !== "provider" && typeof definition.description === "function") {
			return { unpersistable: name };
		}
		if (
			definition.type === "provider" &&
			(definition.id === undefined || definition.args === undefined)
		) {
			throw new Error(`provider tool ${name} is missing id or args`);
		}
		const inputSchema: unknown = await asSchema(definition.inputSchema).jsonSchema;
		const record: Record<string, unknown> = {
			name,
			inputSchema: isObject(inputSchema) ? inputSchema : {},
			...(definition.type === "provider"
				? {
						type: "provider" as const,
						id: definition.id,
						args: definition.args,
						isProviderExecuted: definition.isProviderExecuted,
					}
				: {
						type: "function" as const,
						...(typeof definition.description === "string"
							? { description: definition.description }
							: {}),
					}),
			...("providerOptions" in definition && definition.providerOptions !== undefined
				? { providerOptions: definition.providerOptions }
				: {}),
			...("toModelOutput" in definition && definition.toModelOutput !== undefined
				? { modelOutput: true }
				: {}),
		};
		persisted.push(storedToolSchema.parse(JSON.parse(JSON.stringify(record)) as unknown));
	}
	const parsed = storedToolsSchema.parse(persisted);
	return { tools: restoreToolSet(parsed), json: JSON.stringify(parsed) };
}

export function storedModelOutputTools(value: unknown): string[] {
	return storedToolsSchema
		.parse(value)
		.filter((stored) => stored.modelOutput === true)
		.map((stored) => stored.name);
}

export function restoreToolSet(value: unknown): ToolSet {
	const records = storedToolsSchema.parse(value);
	const tools: ToolSet = {};
	for (const stored of records) {
		if (stored.type === "provider") {
			if (stored.id === undefined || stored.args === undefined) {
				throw new Error(`stored provider tool ${stored.name} is missing id or args`);
			}
			const factory = createProviderDefinedToolFactory<Record<string, unknown>, Record<string, unknown>>({
				id: stored.id,
				inputSchema: jsonSchema<Record<string, unknown>>(stored.inputSchema),
			});
			tools[stored.name] = factory(stored.args);
		} else {
			tools[stored.name] = tool({
				...(stored.description !== undefined ? { description: stored.description } : {}),
				inputSchema: jsonSchema<Record<string, unknown>>(stored.inputSchema),
				...(stored.providerOptions !== undefined
					? { providerOptions: stored.providerOptions }
					: {}),
			});
		}
	}
	return tools;
}

export function mergeFrozenDeclarations(frozenJson: string, live: ToolSet): ToolSet {
	const records = storedToolsSchema.parse(JSON.parse(frozenJson) as unknown);
	const frozen = restoreToolSet(records);
	const unmounted = withStoredResults({}, {});
	const out: ToolSet = {};
	for (const stored of records) {
		const definition = frozen[stored.name];
		if (definition === undefined) continue;
		const liveTool = live[stored.name];
		if (stored.name === "bot" && liveTool === undefined) continue;
		if (definition.type === "provider") {
			if (liveTool?.type === "provider") out[stored.name] = definition;
			continue;
		}
		const liveFunction = liveTool !== undefined && liveTool.type !== "provider" ? liveTool : undefined;
		const liveValidate =
			liveFunction !== undefined ? asSchema(liveFunction.inputSchema).validate : undefined;
		const liveExecute =
			liveFunction !== undefined && "execute" in liveFunction ? liveFunction.execute : undefined;
		const renderer = liveTool === undefined ? unmounted[stored.name] : liveFunction;
		const toModelOutput =
			renderer !== undefined && "toModelOutput" in renderer ? renderer.toModelOutput : undefined;
		out[stored.name] = tool({
			...(definition.description !== undefined ? { description: definition.description } : {}),
			inputSchema:
				liveValidate !== undefined
					? jsonSchema<Record<string, unknown>>(stored.inputSchema, { validate: liveValidate })
					: definition.inputSchema,
			...(definition.providerOptions !== undefined
				? { providerOptions: definition.providerOptions }
				: {}),
			execute:
				liveExecute ??
				(async () => {
					const refusal = `${stored.name} is turned off. It stays listed until this chat is compacted or reset.`;
					return Object.hasOwn(TOOL_RESULTS, stored.name) ? { error: refusal } : refusal;
				}),
			...(toModelOutput !== undefined ? { toModelOutput } : {}),
		});
	}
	return out;
}

export function serializeSdkToolDefs(tools: ToolSet): Array<{
	name: string;
	description: string | null;
	parameters: unknown;
}> {
	const out: Array<{ name: string; description: string | null; parameters: unknown }> = [];
	for (const [name, definition] of Object.entries(tools)) {
		const description =
			definition.type !== "provider" && typeof definition.description === "string"
				? definition.description
				: null;
		const raw: unknown = asSchema(definition.inputSchema).jsonSchema;
		const parameters =
			raw !== null && typeof raw === "object" && typeof (raw as { then?: unknown }).then === "function"
				? null
				: raw;
		out.push({ name, description, parameters });
	}
	return out;
}

export function sdkToolDefsChars(tools: ToolSet): number {
	let total = 0;
	for (const [name, definition] of Object.entries(tools)) {
		let size = name.length;
		if (definition.type !== "provider" && typeof definition.description === "string") {
			size += definition.description.length;
		}
		const js: unknown = asSchema(definition.inputSchema).jsonSchema;
		if (!(isObject(js) && typeof js.then === "function")) {
			size += js === undefined ? 0 : JSON.stringify(js).length;
		}
		total += size + 16;
	}
	return total;
}

export function plainToolErrors(): TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>> {
	const refused = new Map<string, { input: unknown; error: string }>();
	return new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
		transform(part, controller) {
			if (part.type === "tool-call" && part.invalid === true && part.providerExecuted !== true) {
				const call = {
					input: isObject(part.input) ? part.input : {},
					error: errorMessage(part.error),
				};
				refused.set(part.toolCallId, call);
				controller.enqueue({ ...part, ...call });
				return;
			}
			if (part.type === "tool-error" && part.providerExecuted !== true) {
				const call = refused.get(part.toolCallId) ?? { error: errorMessage(part.error) };
				refused.delete(part.toolCallId);
				controller.enqueue({ ...part, ...call });
				return;
			}
			controller.enqueue(part);
		},
	});
}

function toSdkToolOutput(output: ToolOutput): ToolResultOutput {
	if (output.type !== "content") return output;
	return {
		type: "content",
		value: output.value.map((part) =>
			part.type === "text"
				? { type: "text" as const, text: part.text }
				: {
						type: "file" as const,
						mediaType: part.mediaType,
						data: { type: "data" as const, data: part.data },
					},
		),
	};
}

function toSdkTool(definition: Exclude<Tool, { hosted: string }>) {
	const inputSchema =
		definition.jsonSchema === undefined
			? definition.input
			: jsonSchema(definition.jsonSchema, {
					validate: async (value: unknown) => {
						const parsed = await definition.input.safeParseAsync(value);
						return parsed.success
							? { success: true, value: parsed.data }
							: { success: false, error: parsed.error };
					},
				});
	return tool({
		description: definition.description,
		inputSchema,
		async execute(input, options) {
			return await definition.execute(input, {
				toolCallId: options.toolCallId,
				...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
			});
		},
		...(definition.toModelOutput !== undefined
			? {
					toModelOutput: async (options) =>
						// oxlint-disable-next-line typescript/no-non-null-assertion -- the spread is guarded by definition.toModelOutput !== undefined; the closure loses that narrowing
						toSdkToolOutput(await definition.toModelOutput!(options)),
				}
			: {}),
	});
}

export function toToolSet(tools: Tools): ToolSet {
	const out: ToolSet = {};
	for (const [name, definition] of Object.entries(tools)) {
		if (!isDeclared(definition)) continue;
		out[name] = isHosted(definition)
			? openai.tools.webSearch({ externalWebAccess: definition.args.externalWebAccess })
			: toSdkTool(definition);
	}
	return out;
}

export function storedResultTool(render: ResultRenderer): ToolSet[string] {
	return tool({
		inputSchema: jsonSchema<Record<string, unknown>>({ type: "object" }),
		toModelOutput: async ({ output }: { output: unknown }) => toSdkToolOutput(await render({ output })),
	});
}

export function withStoredResults(sdkTools: ToolSet, mounted: Tools): ToolSet {
	const out: ToolSet = { ...sdkTools };
	for (const [name, render] of Object.entries(TOOL_RESULTS)) {
		if (mounted[name] === undefined) out[name] = storedResultTool(render);
	}
	return out;
}

export async function toolSetDeclarations(tools: ToolSet): Promise<ToolDeclaration[]> {
	const declarations: ToolDeclaration[] = [];
	for (const [name, definition] of Object.entries(tools)) {
		if (definition.type === "provider") continue;
		if (typeof definition.description === "function") {
			throw new Error(`tool ${name} has a dynamic description and cannot be declared as input`);
		}
		const schema: unknown = await asSchema(definition.inputSchema).jsonSchema;
		declarations.push({
			type: "function",
			name,
			description: definition.description ?? "",
			parameters: isObject(schema) ? schema : {},
			strict: false,
		});
	}
	return declarations;
}

export function omitFunctionToolsFromRequest(tools: ToolSet): ToolSet {
	const out: ToolSet = {};
	for (const [name, definition] of Object.entries(tools)) {
		if (definition.type === "provider") {
			out[name] = definition;
			continue;
		}
		const providerOptions = definition.providerOptions ?? {};
		out[name] = {
			...definition,
			providerOptions: {
				...providerOptions,
				openai: {
					...(providerOptions.openai ?? {}),
					omitFromRequestTools: true,
				},
			},
		};
	}
	return out;
}
