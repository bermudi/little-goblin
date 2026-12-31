import { describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import {
	chipKey,
	draftFromMessages,
	draftText,
	draftToParts,
	emptyDraft,
	isEmptyDraft,
	joinDrafts,
	normalizeDraft,
	parseChip,
	sameDraft,
	textDraft,
	unsentRemainder,
	uploadState,
	type Chip,
	type Draft,
	type FileChip,
} from "./draft.ts";

const imageRef = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
	path: "attachments/a.png",
	mediaType: "image/png",
	filename: "a.png",
	size: 10,
	...over,
});

const imageChip = (over: Record<string, unknown> = {}): FileChip => ({
	kind: "file",
	state: "ready",
	ref: imageRef(over) as never,
});

const pdfChip = (over: Record<string, unknown> = {}): FileChip => ({
	kind: "file",
	state: "ready",
	ref: {
		path: "attachments/r.pdf",
		mediaType: "application/pdf",
		filename: "report.pdf",
		size: 20,
		...over,
	} as never,
});

const noteChip: Chip = { kind: "note", id: "n-1", title: "Budget" };
const skillChip: Chip = { kind: "skill", ref: { name: "deploy" } };
const tempSkillChip: Chip = { kind: "skill", ref: { url: "https://example.com/t.tar.gz", path: "cache/d41d8/deploy/SKILL.md" } };
const uploadingChip: Chip = {
	kind: "file",
	state: "uploading",
	uploadId: "u-1",
	filename: "b.png",
	mediaType: "image/png",
	size: 30,
};

const text = (t: string): Draft["items"][number] => ({ type: "text", text: t });
const chip = (c: Chip): Draft["items"][number] => ({ type: "chip", chip: c });

const draft = (items: Draft["items"], shelf: FileChip[] = []): Draft => ({ items, shelf });

describe("parseChip", () => {
	test("accepts valid chips and rejects hostile ones", () => {
		expect(parseChip(noteChip)).toEqual(noteChip);
		expect(parseChip(imageChip())).toEqual(imageChip());
		expect(parseChip(uploadingChip)).toEqual(uploadingChip);
		expect(parseChip({ kind: "note", id: "n", title: "t", extra: 1 })).toBeNull();
		expect(parseChip({ kind: "file", state: "ready", ref: { path: "a", mediaType: "image/png" } })).toBeNull();
		expect(parseChip({ kind: "robot", id: "n" })).toBeNull();
		expect(parseChip("note")).toBeNull();
		expect(parseChip({ kind: "file", state: "gone", uploadId: "u" })).toBeNull();
	});
});

describe("chipKey", () => {
	test("keys by identity and state", () => {
		expect(chipKey(imageChip())).toBe("file:attachments/a.png");
		expect(chipKey(uploadingChip)).toBe("file:u-1");
		expect(chipKey(noteChip)).toBe("note:n-1");
		expect(chipKey(skillChip)).toBe("skill:deploy");
		expect(chipKey(tempSkillChip)).toBe("skill:https://example.com/t.tar.gz\ncache/d41d8/deploy/SKILL.md");
	});
});

describe("normalizeDraft", () => {
	const shelfPng = (name: string) => imageChip({ path: `attachments/${name}`, filename: name });

	test("merges adjacent text, drops empty text, and keeps every chip in its place", () => {
		const out = normalizeDraft(
			draft([text("a"), text(""), text("b"), chip(imageChip()), text(" "), chip(pdfChip())], [shelfPng("c.png"), imageChip()]),
		);
		expect(out).toEqual(draft([text("ab"), chip(imageChip()), text(" "), chip(pdfChip())], [shelfPng("c.png"), imageChip()]));
		expect(normalizeDraft(out)).toEqual(out);
	});

	test("an image in the text is also above it, once", () => {
		const out = normalizeDraft(draft([chip(imageChip()), text(" or "), chip(imageChip())]));
		expect(out).toEqual(draft([chip(imageChip()), text(" or "), chip(imageChip())], [imageChip()]));
	});

	test("a file saved above the text goes after the words, once", () => {
		const out = normalizeDraft(draft([text("see")], [pdfChip(), imageChip(), pdfChip()]));
		expect(out).toEqual(draft([text("see "), chip(pdfChip())], [imageChip()]));
		expect(normalizeDraft(out)).toEqual(out);
	});
});

describe("isEmptyDraft / sameDraft / draftText", () => {
	test("blank text with no chips and empty shelf is empty", () => {
		expect(isEmptyDraft(emptyDraft())).toBe(true);
		expect(isEmptyDraft(draft([text("  ")]))).toBe(true);
		expect(isEmptyDraft(draft([text("x")]))).toBe(false);
		expect(isEmptyDraft(draft([], [imageChip()]))).toBe(false);
	});

	test("sameDraft compares content, not identity", () => {
		expect(sameDraft(draft([text("a"), chip(noteChip)]), draft([text("a"), chip({ ...noteChip })]))).toBe(true);
		expect(sameDraft(draft([text("a")]), draft([text("a"), chip(noteChip)]))).toBe(false);
		expect(sameDraft(draft([text("a")], [imageChip()]), draft([text("a")], [imageChip({ path: "attachments/z.png" })]))).toBe(
			false,
		);
	});

	test("draftText joins text items with newlines", () => {
		expect(draftText(textDraft("hi"))).toBe("hi");
		expect(draftText(draft([text("a\nb"), chip(noteChip), text("c")]))).toBe("a\nb\nc");
	});
});

describe("what counts as a changed draft", () => {
	test("a new transcript, note title or quote comment is a change", () => {
		const one = (item: Chip): Draft => ({ items: [{ type: "chip", chip: item }], shelf: [] });
		const quote: Chip = { kind: "quote", id: "q", text: "x", speaker: null };
		expect(sameDraft(one(pdfChip()), one(pdfChip({ transcript: "words" })))).toBe(false);
		expect(sameDraft(one(noteChip), one({ ...noteChip, title: "Renamed" }))).toBe(false);
		expect(sameDraft(one(quote), one({ ...quote, comment: "why?" }))).toBe(false);
	});

	test("empty text between two chips leaves no item behind", () => {
		const kept = normalizeDraft({ items: [{ type: "chip", chip: noteChip }, { type: "text", text: "" }, { type: "chip", chip: skillChip }], shelf: [] });
		expect(kept.items).toHaveLength(2);
	});
});

describe("draftToParts", () => {
	test("trims the ends, keeps inner whitespace, flags chips, and puts images nobody mentions last", () => {
		const parts = draftToParts(
			draft([text(" look at "), chip(noteChip), text(" please "), chip(pdfChip())], [imageChip()]),
		);
		expect(parts).toEqual([
			{ type: "text", text: "look at " },
			{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
			{ type: "text", text: " please " },
			{ type: "data-attachment", data: { path: "attachments/r.pdf", mediaType: "application/pdf", filename: "report.pdf", size: 20, inline: true } },
			{ type: "data-attachment", data: imageRef() },
		]);
	});

	test("whitespace-only text between chips is kept, edge text that trims away is dropped", () => {
		const parts = draftToParts(draft([text("  "), chip(noteChip), text(" "), chip(skillChip), text("  ")]));
		expect(parts).toEqual([
			{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
			{ type: "text", text: " " },
			{ type: "data-skill", data: { name: "deploy", inline: true } },
		]);
	});

	test("a file still uploading is not sent", () => {
		expect(draftToParts(draft([text("a ")], [imageChip(), uploadingChip]))).toEqual([
			{ type: "text", text: "a" },
			{ type: "data-attachment", data: imageRef() },
		]);
	});

	test("speech and transcript fields ride through", () => {
		const ref = { speech: true, transcript: "hello" };
		expect(draftToParts(draft([], [imageChip(ref)]))).toEqual([{ type: "data-attachment", data: imageRef(ref) }]);
	});
});

describe("uploadState", () => {
	test("uploading from items or shelf, ready otherwise", () => {
		expect(uploadState(draft([chip(uploadingChip)]))).toBe("uploading");
		expect(uploadState(draft([], [uploadingChip]))).toBe("uploading");
		expect(uploadState(draft([chip(imageChip())], [imageChip()]))).toBe("ready");
	});
});

describe("unsentRemainder", () => {
	test("equal drafts clear to empty", () => {
		const d = draft([text("hello "), chip(noteChip), text("world")], [imageChip()]);
		expect(unsentRemainder(d, d)).toEqual(emptyDraft());
	});

	test("a text prefix inside the first item leaves the tail and the rest", () => {
		const current = draft([text("hello world"), chip(noteChip)], [imageChip()]);
		const sent = draft([text("hello")]);
		expect(unsentRemainder(current, sent)).toEqual(draft([text(" world"), chip(noteChip)], [imageChip()]));
	});

	test("an item prefix leaves the rest and drops the sent files", () => {
		const kept = imageChip({ path: "attachments/z.png", filename: "z.png" });
		const current = draft([text("hi "), chip(noteChip), text(" and more")], [imageChip(), kept]);
		const sent = draft([text("hi "), chip(noteChip)], [imageChip()]);
		expect(unsentRemainder(current, sent)).toEqual(draft([text(" and more")], [kept]));
	});

	test("a non-prefix returns the current draft", () => {
		const current = draft([text("other")]);
		const sent = draft([text("hello")]);
		expect(unsentRemainder(current, sent)).toBe(current);
		expect(unsentRemainder(current, draft([text("othe"), chip(noteChip)]))).toBe(current);
	});
});

describe("draftFromMessages", () => {
	const message = (parts: unknown[]): UIMessage["parts"] => parts as UIMessage["parts"];

	test("text parts join with a blank line, messages too", () => {
		const out = draftFromMessages([
			message([{ type: "text", text: "a" }, { type: "text", text: "b" }]),
			message([{ type: "text", text: "c" }]),
		]);
		expect(out).toEqual(draft([text("a\n\nb\n\nc")]));
	});

	test("unflagged images go to the shelf, other unflagged chips follow the text with a space", () => {
		const out = draftFromMessages([
			message([
				{ type: "text", text: "see this" },
				{ type: "data-attachment", data: imageRef() },
				{ type: "data-attachment", data: { path: "attachments/r.pdf", mediaType: "application/pdf", filename: "report.pdf", size: 20 } },
				{ type: "data-note", data: { id: "n-1", title: "Budget" } },
				{ type: "data-skill", data: { url: "https://example.com/t.tar.gz", path: "cache/d41d8/deploy/SKILL.md" } },
			]),
		]);
		expect(out).toEqual(
			draft(
				[
					text("see this "),
					chip(pdfChip()),
					chip(noteChip),
					chip(tempSkillChip),
				],
				[imageChip()],
			),
		);
	});

	test("no space before a trailing chip when the text ends in whitespace or is a chip", () => {
		const out = draftFromMessages([
			message([
				{ type: "text", text: "ends space " },
				{ type: "data-note", data: { id: "n-1", title: "Budget" } },
				{ type: "data-skill", data: { name: "deploy" } },
			]),
		]);
		expect(out).toEqual(draft([text("ends space "), chip(noteChip), chip(skillChip)]));
	});

	test("flagged parts become chips in place", () => {
		const out = draftFromMessages([
			message([
				{ type: "text", text: "look " },
				{ type: "data-attachment", data: { ...imageRef(), inline: true } },
				{ type: "text", text: " and " },
				{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
				{ type: "text", text: "please" },
			]),
		]);
		expect(out).toEqual(draft([text("look "), chip(imageChip()), text(" and "), chip(noteChip), text("please")], [imageChip()]));
	});

	test("images keep the order they were sent in, inside the text or after it", () => {
		const second = imageRef({ path: "attachments/b.png", filename: "b.png" });
		const out = draftFromMessages([
			message([
				{ type: "data-attachment", data: { ...imageRef(), inline: true } },
				{ type: "text", text: " first or second?" },
				{ type: "data-attachment", data: second },
			]),
		]);
		expect(out.shelf).toEqual([imageChip(), imageChip(second)]);
	});

	test("malformed refs and parts are skipped", () => {
		const out = draftFromMessages([
			message([
				{ type: "text", text: "hi" },
				{ type: "data-attachment", data: { path: 1 } },
				{ type: "data-note", data: { title: "no id" } },
				{ type: "data-skill", data: {} },
				{ type: "text", text: "!" },
			]),
		]);
		expect(out).toEqual(draft([text("hi\n\n!")]));
	});

	test("a repeated unflagged image stages once", () => {
		const parts = message([{ type: "data-attachment", data: imageRef() }, { type: "data-attachment", data: imageRef() }]);
		expect(draftFromMessages([parts])).toEqual(draft([], [imageChip()]));
	});

	test("round trip with draftFromMessages([draftToParts(d)]) is stable", () => {
		const d = normalizeDraft(
			draft(
				[
					text("look and\n"),
					chip(noteChip),
					chip(skillChip),
					chip(tempSkillChip),
					chip(pdfChip({ sha256: "a".repeat(64) })),
					chip(imageChip()),
				],
				[imageChip(), imageChip({ path: "attachments/z.png", filename: "z.png" })],
			),
		);
		expect(draftToParts(d)[0]).toEqual({ type: "text", text: "look and\n" });
		expect(sameDraft(draftFromMessages([draftToParts(d)]), d)).toBe(true);
	});
});

describe("joinDrafts", () => {
	test("blank line between two non-empty drafts, shelf merged", () => {
		const a = draft([text("a")], [imageChip()]);
		const b = draft([chip(noteChip), text("b")], [imageChip({ path: "attachments/z.png", filename: "z.png" })]);
		expect(joinDrafts(a, b)).toEqual(
			draft([text("a\n\n"), chip(noteChip), text("b")], [imageChip(), imageChip({ path: "attachments/z.png", filename: "z.png" })]),
		);
	});

	test("joining only files adds no blank lines", () => {
		expect(joinDrafts(textDraft("x"), draft([], [imageChip()]))).toEqual(draft([text("x")], [imageChip()]));
		expect(joinDrafts(draft([], [imageChip()]), textDraft("x"))).toEqual(draft([text("x")], [imageChip()]));
	});

	test("an empty side returns the other", () => {
		expect(joinDrafts(emptyDraft(), textDraft("x"))).toEqual(textDraft("x"));
		expect(joinDrafts(textDraft("x"), emptyDraft())).toEqual(textDraft("x"));
	});
});

describe("quote chips", () => {
	test("without quote chips, internal blank lines keep their original bytes", () => {
		expect(draftToParts(textDraft("a\n\n\n\nb"))).toEqual([{ type: "text", text: "a\n\n\n\nb" }]);
	});

	test("only whitespace at quote seams is trimmed", () => {
		const quote: Chip = { kind: "quote", id: "q-seam", text: "q", speaker: "assistant" };
		expect(draftToParts(draft([text("x\n\n\n"), chip(quote), text("\n\n\ny")]))).toEqual([
			{ type: "text", text: "x\n\n[quoting Goblin's earlier reply]\n> q\n\ny" },
		]);
	});

	test("send turns an assistant quote between text into one plain text part", () => {
		const quote: Chip = { kind: "quote", id: "q1", text: "a\nb", speaker: "assistant" };
		expect(draftToParts(draft([text("see "), chip(quote), text("why?")]))).toEqual([
			{ type: "text", text: "see\n\n[quoting Goblin's earlier reply]\n> a\n> b\n\nwhy?" },
		]);
	});

	test("a self-quote keeps the operator annotation and puts the comment outside the quote", () => {
		const quote: Chip = { kind: "quote", id: "q1", text: "line one\n\nline two", speaker: "user", comment: "still true" };
		expect(draftToParts(draft([chip(quote)]))).toEqual([
			{ type: "text", text: "[quoting the operator's earlier message]\n> line one\n>\n> line two\n\nstill true" },
		]);
	});

	test("comments follow quotes and adjacent quotes have one blank line", () => {
		const a: Chip = { kind: "quote", id: "q1", text: "x", speaker: null, comment: "too slow" };
		const b: Chip = { kind: "quote", id: "q2", text: "y", speaker: null };
		expect(draftToParts(draft([chip(a)]))).toEqual([{ type: "text", text: "> x\n\ntoo slow" }]);
		const parts = draftToParts(draft([chip(a), chip(b)]));
		expect(parts).toEqual([{ type: "text", text: "> x\n\ntoo slow\n\n> y" }]);
		expect(JSON.stringify(parts)).not.toContain('"inline"');
	});
});
