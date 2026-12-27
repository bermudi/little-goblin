import { expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { renderToStaticMarkup } from "react-dom/server";
import { ActionBar, MetaLine, turnMeta } from "./MetaLine.tsx";

const message: UIMessage = { id: "a1", role: "assistant", parts: [{ type: "text", text: "hello" }] };

function actionWords(branch: boolean): string[] {
	const html = renderToStaticMarkup(
		<ActionBar
			message={message}
			busy={false}
			onRetry={() => {}}
			token={null}
			rateable
			rating={null}
			ratingPending={false}
			ratingError={null}
			onRate={() => {}}
			onBranch={branch ? () => {} : null}
		/>,
	);
	return [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1] ?? "");
}

test("every word on the reply action row starts with a capital", () => {
	const words = actionWords(true);
	expect(words).toEqual(["Copy", "▶ Read", "Helpful", "Bad", "↻ Retry", "⑂ Branch"]);
	for (const word of words) expect(word.replace(/^[^A-Za-z]+/, "")).toMatch(/^[A-Z]/);
});

function metaHtml(finishReason: string): string {
	const meta = turnMeta({ ...message, metadata: { model: "claude/x", durationMs: 1000, finishReason } });
	if (meta === null) throw new Error("expected turn metadata");
	return renderToStaticMarkup(<MetaLine meta={meta} />);
}

test("an answer cut at the output limit says so in a plain line", () => {
	expect(metaHtml("length")).toContain("<p class=\"answer-cut\">The answer was cut at the model&#x27;s output limit.</p>");
	expect(metaHtml("length")).not.toContain("· length");
	expect(metaHtml("stop")).not.toContain("output limit");
	expect(metaHtml("content-filter")).toContain("content-filter");
});
