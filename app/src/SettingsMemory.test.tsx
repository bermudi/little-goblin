import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SettingsCtx } from "./settingsKit.tsx";
import { SettingsMemory } from "./SettingsMemory.tsx";

test("the memory card shows its status detail as a sentence", () => {
	const ctx = {
		draft: { memory: { baseUrl: "http://127.0.0.1:1", bankId: "bank", budget: "mid" } },
		setDraft: () => {},
		status: { memory: { state: "pending", detail: "2 retentions draining", queued: 2, blocked: 0, lastRecallAt: null, lastRecallOk: null } },
		capStates: null,
		last: { current: {} },
	} as unknown as SettingsCtx;
	expect(renderToStaticMarkup(<SettingsMemory ctx={ctx} />)).toContain(">2 retentions draining.</div>");
});
