import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PinActionGlyph, PinGlyph, UnpinGlyph } from "./glyphs.tsx";

test("the pin mark and the pin action draw the same pin at their own sizes", () => {
	const mark = renderToStaticMarkup(<PinGlyph />);
	const action = renderToStaticMarkup(<PinActionGlyph />);
	expect(mark).toContain('width="10"');
	expect(mark).toContain('class="conv-pin"');
	expect(action).toContain('width="12"');
	const drawing = (markup: string) => markup.match(/<path.*<\/line>|<path.*\/>/)?.[0];
	expect(drawing(mark)).toBe(drawing(action));
	expect(renderToStaticMarkup(<UnpinGlyph />)).toContain(drawing(action) ?? "?");
});
