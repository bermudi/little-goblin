import { expect, test } from "bun:test";
import { nearBestFacts, shouldSkipAutomaticRecall } from "./recall-policy.ts";

test("small talk with accents or apostrophes is still small talk", () => {
	for (const query of ["¿Cómo va?", "what's up?", "what’s new?"]) {
		expect(shouldSkipAutomaticRecall(query)).toBe(true);
	}
	expect(shouldSkipAutomaticRecall("¿Cómo va el dentista?")).toBe(false);
});

test("a fact a tenth behind the best is still near it", () => {
	const fact = (id: string, semantic: number) => ({ id, text: id, scores: { semantic, final: 1 } });
	expect(nearBestFacts([fact("best", 0.8), fact("edge", 0.7), fact("far", 0.69)]).map((f) => f.id))
		.toEqual(["best", "edge"]);
});
