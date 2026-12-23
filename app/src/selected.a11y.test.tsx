import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { ChipsEditor, Seg } from "./settingsKit.tsx";

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");

test("a screen reader is told which of a row of choices is chosen", () => {
	const html = renderToStaticMarkup(<Seg value="high" options={["low", "high"] as const} onChange={() => {}} ariaLabel="Thinking" />);
	expect([...html.matchAll(/aria-pressed="(true|false)"/g)].map((m) => m[1])).toEqual(["false", "true"]);
});

test("the open section, file or page says it is the current one", () => {
	expect(read("SettingsView.tsx")).toContain('aria-current={eff === s.key ? "page" : undefined}');
	expect(read("SkillsView.tsx")).toContain('aria-current={current === f ? "true" : undefined}');
	expect(read("TelegramDoor.tsx")).toContain('aria-current={page === p.key ? "page" : undefined}');
});

test("each Add button says what it adds", () => {
	const html = renderToStaticMarkup(<ChipsEditor values={[]} onAdd={() => {}} onRemove={() => {}} placeholder="id" ariaLabel="add operator" />);
	expect(html).toContain('aria-label="Add operator"');
});
