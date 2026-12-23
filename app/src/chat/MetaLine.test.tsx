import { expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { renderToStaticMarkup } from "react-dom/server";
import { ActionBar } from "./MetaLine.tsx";

const message: UIMessage = { id: "a1", role: "assistant", parts: [{ type: "text", text: "hello" }] };

function actionWords(branch: boolean): string[] {
	const html = renderToStaticMarkup(
		<ActionBar
			message={message}
			isLastAssistant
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
