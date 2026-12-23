import { describe, expect, test } from "bun:test";
import { sanitizeTitle } from "./title.ts";

describe("sanitizeTitle", () => {
	test("strips decoration the model was told not to add", () => {
		expect(sanitizeTitle('"Math questions"\nmore text here')).toBe("Math questions");
		expect(sanitizeTitle("## Project planning.")).toBe("Project planning");
		expect(sanitizeTitle("\n\nTrip plans")).toBe("Trip plans");
		expect(sanitizeTitle("**Deploy  checklist**")).toBe("Deploy checklist");
		expect(sanitizeTitle('"Math questions".')).toBe("Math questions");
		expect(sanitizeTitle('"Math questions')).toBe("Math questions");
		expect(sanitizeTitle("## Plans ##")).toBe("Plans");
	});

	test("keeps a mark that is part of the title", () => {
		expect(sanitizeTitle("Learning C#")).toBe("Learning C#");
		expect(sanitizeTitle('Notes on "Dune"')).toBe('Notes on "Dune"');
		expect(sanitizeTitle('"Dune" and "Solaris"')).toBe('"Dune" and "Solaris"');
		expect(sanitizeTitle("**Notes** on the **Dune** film")).toBe("**Notes** on the **Dune** film");
	});

	test("returns null when nothing usable remains", () => {
		expect(sanitizeTitle("")).toBeNull();
		expect(sanitizeTitle("   \n  ")).toBeNull();
		expect(sanitizeTitle('""')).toBeNull();
	});

	test("caps at the Telegram topic-name limit", () => {
		const long = `x`.repeat(200);
		expect(sanitizeTitle(long)).toHaveLength(128);
	});

	test("never exceeds 128 UTF-16 units and never splits an emoji", () => {
		const emoji = "😀".repeat(100);
		const cut = sanitizeTitle(emoji) ?? "";
		expect(cut.length).toBeLessThanOrEqual(128);
		expect([...cut].every((c) => c === "😀")).toBe(true);
		const odd = sanitizeTitle(`a${"😀".repeat(100)}`) ?? "";
		expect(odd.length).toBeLessThanOrEqual(128);
		expect([...odd].slice(1).every((c) => c === "😀")).toBe(true);
	});
});
