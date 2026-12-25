import { expect, test } from "bun:test";
import { hiddenTextRefusal } from "./hidden-text.ts";

const chars = (...points: number[]) => String.fromCodePoint(...points);

test("ordinary emoji and right-to-left or joined writing pass", () => {
	for (const text of [
		`family ${chars(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)}`,
		`flag ${chars(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)}`,
		`Scotland ${chars(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f)}`,
		`Persian ${chars(0x645, 0x6cc, 0x200c, 0x62e)}`,
		`Hebrew ${chars(0x5d0, 0x200f)}!`,
		`Japanese ${chars(0x845b, 0xe0100)}`,
	]) {
		expect(hiddenTextRefusal(text)).toBeNull();
	}
});

test("text a reader cannot see is named and refused", () => {
	for (const [text, name] of [
		[chars(0xe0041), "U+E0041"],
		[`${chars(0x1f3f4, 0xe0067, 0xe0062, 0xe0078, 0xe007f)}`, "U+E0067"],
		[`invoice${chars(0x202e)}fdp.exe`, "U+202E"],
		[`a${chars(0x200b, 0x200c, 0x200b)}b`, "U+200B"],
		[`a${chars(0xe0101)}`, "U+E0101"],
	] as const) {
		expect(hiddenTextRefusal("plain", null, text)).toContain(name);
	}
});
