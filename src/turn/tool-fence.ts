
import { isHosted } from "../tool.ts";
import type { ToolCallContext, Tools } from "../tool.ts";
import { bindScriptDispatch } from "../agent/tools/script.ts";
import type { ToolDispatch } from "../agent/tools/script.ts";
import { bindCommandDispatch } from "../agent/tools/goblin-channel.ts";
import { log } from "../log.ts";
import { classifyRetry } from "./retry-guard.ts";
import type { RetryGuard } from "./retry-guard.ts";
import { replayKey } from "../turn-journal.ts";
import type { TurnJournal } from "../turn-journal.ts";
import { policyOf as defaultPolicyOf, PUBLIC_TOOL_NAMES } from "../agent/tool-policy.ts";
import type { ToolPolicy, ToolRule } from "../agent/tool-policy.ts";
import type { SourceStore } from "../sources.ts";

const STEER_SKIPPED = "skipped: the user sent new input; re-issue if still needed";

export function fenceTools(opts: {
	tools: Tools;
	convId: string;
	epoch: number;
	journal: TurnJournal | undefined;
	checkAuthority: () => void;
	runId?: string;
	guard?: RetryGuard | undefined;
	journalFault?: { current: Error | undefined };
	onJournalFault?: () => void;
	steerWaiting?: (() => boolean) | undefined;
	sources: SourceStore;
	policyOf?: (name: string) => ToolPolicy;
	fileActionRequest?: (call: { tool: string; input: unknown; toolCallId: string; runId: string; raw: Exclude<Tools[string], { hosted: string }> }) =>
		{ id: number } | { refused: string } | Promise<{ id: number } | { refused: string }>;
	onActionRequested?: () => void;
	refusalHint?: (tool: string, input: unknown) => string | null;
	enforceRuleOfTwo?: () => boolean;
	operatorChat?: () => boolean;
}): Tools {
	const { tools, convId, journal, checkAuthority, runId, guard, journalFault, onJournalFault } =
		opts;
	const note = (write: () => void): void => {
		try {
			write();
		} catch (err) {
			if (journalFault !== undefined && journalFault.current === undefined) {
				journalFault.current = err instanceof Error ? err : new Error(String(err), { cause: err });
			}
			onJournalFault?.();
			throw err;
		}
	};
	let actionsInFlight = 0;
	let actionRequestFiled = false;
	let actionRequestInFlight = false;
	const hostBashCallIds = new Set<string>();
	const actedScripts = new Set<string>();
	const refuse = (name: string, options: ToolCallContext, message: string, input?: unknown) => {
		const hint = opts.refusalHint?.(name, input) ?? null;
		const value = { error: hint === null ? message : `${message} ${hint}` };
		if (journal !== undefined && runId !== undefined) {
			note(() => journal.noteToolResult(runId, options.toolCallId, value, { replayed: true }));
		}
		log.info("rule of two: action refused", {
			conversation: convId,
			tool: name,
			toolCallId: options.toolCallId,
		});
		return value;
	};
	const dispatch: ToolDispatch = (name, input, options) => {
		const raw = tools[name];
		if (raw === undefined || isHosted(raw)) throw new Error(`tool ${name} has no execute`);
		const execute = raw.execute.bind(raw);
		checkAuthority();
		if (journalFault?.current !== undefined) throw journalFault.current;
		const access = opts.sources.accessOf(convId);
		const ruleOfTwoOff = !(opts.enforceRuleOfTwo ?? (() => true))() && access.kind !== "public";
		let suppressionLogged = false;
		let waived: "refuse" | "file" | null = null;
		const logAllowed = (
			name: string,
			options: ToolCallContext,
			would: "refuse" | "file" | "withhold",
		): void => {
			if (suppressionLogged) return;
			suppressionLogged = true;
			log.info("rule of two off: call allowed", {
				conversation: convId,
				tool: name,
				toolCallId: options.toolCallId,
				would,
			});
		};
		if (access.kind === "public") {
			const allowed =
				access.active &&
				(PUBLIC_TOOL_NAMES as readonly string[]).includes(name) &&
				options.viaScript === undefined &&
				options.viaBash === undefined;
			if (!allowed) {
				return refuse(
					name,
					options,
					access.active ? "public work can only search and fetch" : "this public lookup has ended",
				);
			}
		}
		const policy = (opts.policyOf ?? defaultPolicyOf)(name);
		const policyContext = raw.policyContext?.(input);
		const declaredRule: ToolRule = policy.rule(input, policyContext);
		const rule: ToolRule =
			access.kind === "public" ? { read: "untrusted", acts: false } : declaredRule;
		const deliversHome =
			policy.ownChatDelivery === true &&
			access.kind === "private-analysis" &&
			options.viaScript === undefined &&
			options.viaBash === undefined &&
			opts.operatorChat?.() === true;
		const markedAction =
			rule.acts &&
			!deliversHome &&
			(policy.alwaysApprove === true || (!ruleOfTwoOff && access.kind === "private-analysis"));
		const nestedCommand =
			policy.command &&
			options.viaBash !== undefined &&
			hostBashCallIds.has(options.viaBash);
		if (rule.acts && (actionRequestFiled || actionRequestInFlight)) {
			return refuse(name, options, "an approval request is waiting; stop here", input);
		}
		const shouldFileAction =
			!nestedCommand &&
			rule.acts &&
			markedAction &&
			options.viaScript === undefined &&
			policy.approvable !== false &&
			opts.fileActionRequest !== undefined;
		if (ruleOfTwoOff && rule.acts && !deliversHome && access.kind === "private-analysis" && policy.alwaysApprove !== true) {
			const wouldFile =
				!nestedCommand &&
				options.viaScript === undefined &&
				policy.approvable !== false &&
				opts.fileActionRequest !== undefined &&
				!(rule.read === "untrusted" && name !== "bash");
			waived = wouldFile ? "file" : "refuse";
		}
		if (markedAction && !shouldFileAction) {
			const taint = access.kind === "private-analysis"
				? `this chat has read untrusted content (${access.origins.join(", ")})`
				: null;
			if (policy.approvable === false && taint !== null) {
				return refuse(
					name,
					options,
					`blocked: ${name} can't run in a chat that read untrusted content, and ${taint}. Approval can't unblock it. Nothing ran; say so plainly.`,
					input,
				);
			}
			const refusal = options.viaScript !== undefined || nestedCommand
				? "call the tool directly so it can be filed for approval"
				: policy.approvable === false
					? "this tool can't be filed for approval"
					: "this action needs approval; start an app chat to request it";
			return refuse(
				name,
				options,
				taint !== null
					? `needs the operator's approval: ${taint}; ${refusal}`
					: `needs the operator's approval in the app; ${refusal}`,
				input,
			);
		}
		if (
			!nestedCommand &&
			rule.acts &&
			rule.read === "untrusted" &&
			name !== "bash"
		) {
			if (ruleOfTwoOff) {
				waived ??= "refuse";
			} else {
				return refuse(
					name,
					options,
					"this call's effects can't be bounded; the operator must do it",
					input,
				);
			}
		}
		let observedRead: { trust: "trusted" | "untrusted"; origins: string[] } | null = null;
		const callOptions = {
			...options,
			noteRead(source: { trust: "trusted" | "untrusted"; origins: string[] }) {
				if (observedRead === null) {
					observedRead = { trust: source.trust, origins: [...source.origins] };
				} else {
					if (source.trust === "untrusted") observedRead.trust = "untrusted";
					observedRead.origins = [...new Set([...observedRead.origins, ...source.origins])];
				}
			},
		};
		if (opts.steerWaiting?.() === true) {
			const value = { error: STEER_SKIPPED };
			if (journal !== undefined && runId !== undefined) {
				note(() => journal.noteToolResult(runId, options.toolCallId, value, { replayed: true }));
			}
			log.info("tool call skipped — steer waiting", {
				conversation: convId,
				tool: name,
				toolCallId: options.toolCallId,
			});
			return value;
		}
		if (journal !== undefined && runId !== undefined) {
			const verdict = classifyRetry(name, guard?.get(replayKey(name, input)));
			if (verdict.kind === "refuse") {
				const value = { error: verdict.error };
				note(() =>
					journal.noteToolResult(runId, options.toolCallId, value, {
						replayed: true,
					}),
				);
				log.info("tool call refused by the recovery fence", {
					conversation: convId,
					tool: name,
					toolCallId: options.toolCallId,
				});
				return value;
			}
			note(() => journal.noteToolDispatch(runId, options.toolCallId, name, input));
		}
		if (waived !== null) logAllowed(name, options, waived);
		if (deliversHome && !ruleOfTwoOff) {
			log.info("rule of two: delivery to the operator's own chat allowed", {
				conversation: convId,
				tool: name,
				toolCallId: options.toolCallId,
			});
		}
		if (shouldFileAction && markedAction) {
			const fileActionRequest = opts.fileActionRequest;
			if (fileActionRequest === undefined) return refuse(name, options, "this action needs approval; start an app chat to request it", input);
			actionRequestInFlight = true;
			const finishFiling = (filed: { id: number } | { refused: string }): unknown => {
				actionRequestInFlight = false;
				if ("id" in filed) actionRequestFiled = true;
				if ("id" in filed) {
					const value = {
						pending: filed.id,
						note: `Filed for the operator's approval in the app as request ${filed.id}. Nothing ran. Stop here and say in one line what is waiting.`,
					};
					if (journal !== undefined && runId !== undefined) {
						note(() => journal.noteToolResult(runId, options.toolCallId, value, { replayed: true }));
					}
					opts.onActionRequested?.();
					log.info("rule of two: action request filed", {
						conversation: convId,
						tool: name,
						toolCallId: options.toolCallId,
						request: filed.id,
					});
					return value;
				}
				return refuse(name, options, filed.refused, input);
			};
			try {
				const filed = fileActionRequest({
					tool: name,
					input,
					toolCallId: options.toolCallId,
					runId: runId ?? "untracked",
					raw,
				});
				return Promise.resolve(filed).then(finishFiling, (err: unknown) => {
					actionRequestInFlight = false;
					throw err;
				});
			} catch (err) {
				actionRequestInFlight = false;
				throw err;
			}
		}
		if (!nestedCommand && rule.read === "untrusted") {
			const scriptActed = options.viaScript !== undefined && actedScripts.has(options.viaScript);
			if (actionsInFlight > 0 || scriptActed) {
				if (!ruleOfTwoOff) {
					return refuse(
						name,
						options,
						actionsInFlight > 0
							? "untrusted content was withheld because an action is in flight; re-issue after it ends"
							: "untrusted content was withheld because this script already acted; read it in a separate call",
					);
				}
				logAllowed(name, options, "withhold");
			}
			opts.sources.markConversation(convId, [`tool:${name}`]);
		}
		const trackedAction = rule.acts && !nestedCommand && !deliversHome;
		if (trackedAction && options.viaScript !== undefined) actedScripts.add(options.viaScript);
		const hostBash = name === "bash";
		if (trackedAction) actionsInFlight++;
		if (hostBash) hostBashCallIds.add(options.toolCallId);
		const release = () => {
			if (trackedAction) actionsInFlight--;
			if (hostBash) hostBashCallIds.delete(options.toolCallId);
			actedScripts.delete(options.toolCallId);
		};
		let result: ReturnType<typeof execute>;
		try {
			result = execute(input, callOptions);
		} catch (err) {
			release();
			if (journal !== undefined && runId !== undefined) {
				note(() => journal.noteToolError(runId, options.toolCallId, err));
			}
			throw err;
		}
		const finish = (value: unknown): unknown => {
			if (rule.read === "lookup" && observedRead === null) {
				observedRead = { trust: "untrusted", origins: ["unknown"] };
			}
			if (observedRead?.trust === "untrusted") {
				opts.sources.markConversation(convId, observedRead.origins);
				const withheld =
					!nestedCommand && actionsInFlight > (trackedAction ? 1 : 0)
						? "untrusted content was withheld because an action is in flight; re-issue after it ends"
						: options.viaScript !== undefined && actedScripts.has(options.viaScript)
							? "untrusted content was withheld because this script already acted; read it in a separate call"
							: null;
				if (withheld !== null) {
					if (ruleOfTwoOff) logAllowed(name, options, "withhold");
					else value = { error: withheld };
				}
			}
			if (journal !== undefined && runId !== undefined) {
				note(() => journal.noteToolResult(runId, options.toolCallId, value));
			}
			return value;
		};
		if (
			result !== null &&
			typeof result === "object" &&
			"then" in result &&
			typeof result.then === "function"
		) {
			return Promise.resolve(result).then(
				(value) => finish(value),
				(err: unknown) => {
					if (journal !== undefined && runId !== undefined) {
						note(() => journal.noteToolError(runId, options.toolCallId, err));
					}
					throw err;
				},
			).finally(() => {
				release();
			});
		}
		try {
			return finish(result);
		} finally {
			release();
		}
	};
	const mountAccess = opts.sources.accessOf(convId);
	const out: Tools = {};
	for (const [name, t] of Object.entries(tools)) {
		if (mountAccess.kind === "public") {
			if (!mountAccess.active) continue;
			if (!(PUBLIC_TOOL_NAMES as readonly string[]).includes(name)) continue;
			if (isHosted(t)) continue;
		}
		out[name] =
			isHosted(t)
				? t
				: {
						...t,
						execute: (input: unknown, options: ToolCallContext) =>
							dispatch(name, input, options),
					};
	}
	if (mountAccess.kind !== "public") {
		bindScriptDispatch(tools, dispatch);
		bindCommandDispatch(tools, dispatch);
	}
	return out;
}
