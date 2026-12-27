import { useEffect, useRef, useState } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { AppBot, AppBotMemory, AppBotPatch, AppConfigView } from "../../src/http/app-wire.ts";
import { getBotMemory, getConfig, moveBotChatBack, patchBot, previewConfig } from "./api.ts";
import { BotAvatar } from "./BotAvatar.tsx";
import { goblinStatusText } from "./GoblinPanel.tsx";
import { Markdown } from "./markdown.tsx";
import { LoadFailed } from "./opsShared.tsx";
import { useConfirm } from "./confirm.tsx";

export function BotPage({ token, bot, tab, working, onOpenMain, onChanged, onDirtyChange, onBeforeMoveBack, onMovedBack, onTab }: {
	token: string | null;
	bot: AppBot;
	tab: "settings" | "memory";
	working: number;
	onOpenMain: () => void;
	onChanged: () => Promise<unknown>;
	onDirtyChange: (dirty: boolean) => void;
	onBeforeMoveBack: () => Promise<boolean>;
	onMovedBack: (conversationId: string) => void;
	onTab: (tab: "settings" | "memory") => void;
}) {
	const { name, instructions } = bot;
	const model = bot.model ?? "";
	const thinking = bot.thinking ?? "";
	const [draft, setDraft] = useState({ name, instructions, model, thinking });
	const [config, setConfig] = useState<AppConfigView | null>(null);
	const [modelPreview, setModelPreview] = useState<{
		token: string | null;
		model: string;
		thinking: string;
		result: AppConfigView | string;
	} | null>(null);
	const [memory, setMemory] = useState<AppBotMemory | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [memoryError, setMemoryError] = useState<string | null>(null);
	const [memoryAttempt, setMemoryAttempt] = useState(0);
	const [configError, setConfigError] = useState<string | null>(null);
	const [configAttempt, setConfigAttempt] = useState(0);
	const confirm = useConfirm();
	const served = useRef({ name, instructions, model, thinking });
	useEffect(() => {
		const before = served.current;
		served.current = { name, instructions, model, thinking };
		setDraft((d) => ({
			name: d.name === before.name ? name : d.name,
			instructions: d.instructions === before.instructions ? instructions : d.instructions,
			model: d.model === before.model ? model : d.model,
			thinking: d.thinking === before.thinking ? thinking : d.thinking,
		}));
	}, [name, instructions, model, thinking]);
	useEffect(() => {
		let active = true;
		setConfigError(null);
		void getConfig(token).then(
			(value) => { if (active) setConfig(value); },
			(err: unknown) => { if (active) setConfigError(err instanceof Error ? err.message : String(err)); },
		);
		return () => { active = false; };
	}, [token, configAttempt]);
	const selectedModel = draft.model || config?.model;
	const requestedThinking = draft.thinking || config?.thinking;
	const needsPreview = config !== null && (
		selectedModel !== config.model || (draft.thinking !== "" && !config.thinkingLevels.includes(draft.thinking))
	);
	useEffect(() => {
		if (!needsPreview || selectedModel === undefined || requestedThinking === undefined) return;
		let active = true;
		const complete = (result: AppConfigView | string) => {
			if (active) setModelPreview({ token, model: selectedModel, thinking: requestedThinking, result });
		};
		void previewConfig(token, { model: selectedModel, thinking: requestedThinking }).then(
			complete,
			(err: unknown) => complete(err instanceof Error ? err.message : String(err)),
		);
		return () => { active = false; };
	}, [token, needsPreview, selectedModel, requestedThinking]);
	const preview = modelPreview?.token === token && modelPreview.model === selectedModel &&
		modelPreview.thinking === requestedThinking ? modelPreview.result : null;
	const selectedConfig = needsPreview ? (typeof preview === "string" ? null : preview) : config;
	const displayedThinking = selectedConfig !== null && draft.thinking !== "" &&
		!selectedConfig.thinkingLevels.includes(draft.thinking) ? selectedConfig.thinking : draft.thinking;
	const thinkingOptions = selectedConfig?.thinkingLevels ?? (displayedThinking === "" ? [] : [displayedThinking]);
	const modelSettingsChanged = draft.model !== model || draft.thinking !== thinking;
	const nameless = draft.name.trim() === "";
	const saveBlocked = pending || nameless || (modelSettingsChanged && selectedConfig === null);
	const dirty = modelSettingsChanged || draft.name !== name || draft.instructions !== instructions;
	useEffect(() => setError(null), [draft.name, draft.instructions, draft.model, draft.thinking]);
	useEffect(() => {
		onDirtyChange(dirty);
		return () => onDirtyChange(false);
	}, [dirty, onDirtyChange]);
	useEffect(() => {
		if (tab !== "memory") return;
		let active = true;
		setMemory(null);
		setMemoryError(null);
		void getBotMemory(token, bot.id).then(
			(value) => { if (active) setMemory(value); },
			(err: unknown) => { if (active) setMemoryError(err instanceof Error ? err.message : String(err)); },
		);
		return () => { active = false; };
	}, [token, bot.id, bot.folder, tab, memoryAttempt]);
	const models = [...new Set([
		...(model === "" ? [] : [model]),
		...(config?.pickerModels ?? config?.catalog.flatMap((group) => group.models.map((entry) => `${group.provider}/${entry.id}`)) ?? []),
	])];
	const save = async () => {
		if (saveBlocked) return;
		const patch: AppBotPatch = {};
		if (draft.name !== bot.name) patch.name = draft.name;
		if (draft.instructions !== bot.instructions) patch.instructions = draft.instructions;
		if (draft.model !== model) patch.model = draft.model || null;
		if (modelSettingsChanged && displayedThinking !== thinking) {
			patch.thinking = displayedThinking || null;
		}
		if (Object.keys(patch).length === 0) return;
		setPending(true); setError(null);
		try {
			await patchBot(token, bot.id, patch);
			served.current = draft;
			await onChanged();
		}
		catch (err) { setError(err instanceof Error ? err.message : String(err)); }
		finally { setPending(false); }
	};
	const moveBack = async () => {
		if (pending) return;
		const ok = await confirm.ask({
			message: "Move this chat back to Little Goblin? The chat keeps its messages and links as a Little Goblin side chat. The bot is removed, with its name, instructions and model settings. Files in its folder stay on Goblin's computer.",
			confirmLabel: "Move back",
			danger: true,
		});
		if (!ok || !(await onBeforeMoveBack())) return;
		setPending(true); setError(null);
		try { onMovedBack((await moveBotChatBack(token, bot.id)).conversationId); }
		catch (err) { setError(err instanceof Error ? err.message : String(err)); }
		finally { setPending(false); }
	};
	return <div className="ops bot-settings">
		<header className="bot-page-header">
			<BotAvatar name={bot.name} large />
			<div><h1>{bot.name}</h1><p>{goblinStatusText(working)}</p></div>
			<a className="addbtn" href={`/app/c/${bot.mainConversationId.slice("app/".length)}`} onClick={(event) => {
				if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
				event.preventDefault();
				onOpenMain();
			}}>Open main chat</a>
		</header>
		<Tabs value={tab} onValueChange={(v) => { if (v === "settings" || v === "memory") onTab(v); }}>
			<TabsList aria-label={`${bot.name} bot page`}>
				<TabsTab value="settings">Settings</TabsTab><TabsTab value="memory">Memory</TabsTab>
			</TabsList>
			<TabsPanel value="settings">
				<div className="bot-settings-fields">
					<label htmlFor="bot-name">Name</label><input id="bot-name" value={draft.name} disabled={pending} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
					<label htmlFor="bot-model">Default model</label><select id="bot-model" value={draft.model} disabled={pending} onChange={(e) => setDraft({ ...draft, model: e.target.value })}><option value="">App default ({config?.model ?? "loading"})</option>{models.map((m) => <option key={m} value={m}>{m}</option>)}</select>
					<label htmlFor="bot-thinking">Thinking</label><select id="bot-thinking" value={displayedThinking} disabled={pending || selectedConfig === null} onChange={(e) => setDraft({ ...draft, thinking: e.target.value })}><option value="">App default ({config?.thinking ?? "loading"})</option>{thinkingOptions.map((level) => <option key={level} value={level}>{level}</option>)}</select>
					<label htmlFor="bot-instructions">Instructions</label><textarea id="bot-instructions" value={draft.instructions} disabled={pending} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} />
					<label>Folder</label><p>{bot.folder ?? "No folder"}</p>
					<span /><div className="bot-save"><button className="addbtn" disabled={saveBlocked} onClick={() => void save()}>{pending ? "Saving…" : "Save"}</button> <span>Model and thinking apply from the main chat's next turn. Instructions apply to fresh conversations.</span></div>
				</div>
				{bot.canMoveBack && <section className="card bot-settings-move"><div><p>The main chat returns to Little Goblin’s side chats with its history intact.</p><button type="button" className="danger" disabled={pending} onClick={() => void moveBack()}>Move back to Little Goblin</button></div></section>}
			</TabsPanel>
			<TabsPanel value="memory">
				{memoryError !== null ? <LoadFailed what="memory" reason={memoryError} onRetry={() => setMemoryAttempt((n) => n + 1)} /> : memory === null ? <p>Loading memory…</p> : memory.path === null ? <p>This bot has no folder, so it has no memory file.</p> : memory.text === null ? <p>No MEMORY.md yet. The bot writes it as it learns.</p> : <Markdown text={memory.text} token={token} />}
				{memory?.path !== null && memory !== null && <p className="bot-memory-path">{memory.path}</p>}
				{memory?.truncated && <p>Preview shortened. Read the file for the rest.</p>}
			</TabsPanel>
		</Tabs>
		{configError !== null && <LoadFailed what="the model settings" reason={configError} onRetry={() => setConfigAttempt((n) => n + 1)} />}
		{nameless && <p className="err-inline" role="alert">A bot needs a name.</p>}
		{error !== null && <p className="err-inline" role="alert">{error}</p>}
		{needsPreview && typeof preview === "string" && <p className="err-inline" role="alert">{preview}</p>}
		{confirm.view}
	</div>;
}

export function LittleGoblinSettings({ token, openSettings, openFiles }: {
	token: string | null;
	openSettings: () => void;
	openFiles: () => void;
}) {
	const [config, setConfig] = useState<AppConfigView | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let active = true;
		setFailed(null);
		void getConfig(token).then(
			(value) => { if (active) setConfig(value); },
			(err: unknown) => { if (active) setFailed(err instanceof Error ? err.message : String(err)); },
		);
		return () => { active = false; };
	}, [token, attempt]);
	return <>
	{failed !== null && <LoadFailed what="the model settings" reason={failed} onRetry={() => setAttempt((n) => n + 1)} />}
	<dl className="bot-settings-fields">
		<dt>Name</dt><dd>Little Goblin</dd>
		<dt>Default model</dt><dd>{config?.model ?? (failed !== null ? "Unavailable" : "Loading…")}</dd>
		<dt>Thinking</dt><dd>{config?.thinking ?? (failed !== null ? "Unavailable" : "Loading…")} · <button type="button" className="link" onClick={openSettings}>App settings</button></dd>
		<dt>Instructions</dt><dd>SOUL.md, AGENTS.md, USER.md · <button type="button" className="link" onClick={openFiles}>Open files</button></dd>
		<dt>Folder</dt><dd>workspace/</dd>
	</dl>
	</>;
}
