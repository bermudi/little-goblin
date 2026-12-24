import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import type { Message } from "../message.ts";
import {
	acceptsMedia,
	attachmentPart,
	ATTACHMENT_PART,
	INLINE_ITEM_MAX_BYTES,
	isStoredAttachmentPath,
	materializeAttachments,
	persistAttachment,
} from "./attachments.ts";
import { paths } from "../home-layout.ts";
import { setLogStream } from "../log.ts";
import { tmpDir, useHome } from "../testkit.ts";

describe("acceptsMedia", () => {
	test("media types map to their own modality; documents never inline", () => {
		expect(acceptsMedia(new Set(["text", "image"]), "image/webp")).toBe(true);
		expect(acceptsMedia(new Set(["text"]), "image/jpeg")).toBe(false);
		expect(acceptsMedia(new Set(["audio"]), "audio/ogg")).toBe(true);
		expect(acceptsMedia(new Set(["video"]), "video/mp4")).toBe(true);
		expect(acceptsMedia(new Set(["file"]), "application/pdf")).toBe(false);
		expect(acceptsMedia(new Set(["file"]), "image/png")).toBe(false);
		expect(acceptsMedia(new Set(["pdf"]), "application/pdf")).toBe(false);
		expect(acceptsMedia(new Set(["file"]), "text/plain")).toBe(false);
	});
});

const msg = (path: string, size = 4): Message => ({
	id: "u1",
	role: "user",
	parts: [attachmentPart({ path, mediaType: "image/png", filename: "x.png", size })],
});

describe("materializeAttachments", () => {
	test("persisted image keeps its original inline bytes after workspace overwrite", async () => {
		useHome();
		const original = Buffer.from("original-image");
		const saved = await persistAttachment("image-1", "x.png", "test", async (temp) => {
			writeFileSync(temp, original);
		}, undefined, "image/png");
		const ref = {
			path: saved.path, sha256: saved.sha256, mediaType: "image/png", filename: "x.png", size: saved.size,
		};
		const first = await materializeAttachments(
			[{ id: "u1", role: "user", parts: [attachmentPart(ref)] }],
			new Set(["image"]),
		);
		writeFileSync(saved.path, "replacement");
		const second = await materializeAttachments(
			[{ id: "u1", role: "user", parts: [attachmentPart(ref)] }],
			new Set(["image"]),
		);
		expect((first[0]!.parts[0] as { url: string }).url).toBe(
			`data:image/png;base64,${original.toString("base64")}`,
		);
		expect((second[0]!.parts[0] as { url: string }).url).toBe(
			(first[0]!.parts[0] as { url: string }).url,
		);
	});

	test("persisted image stays inline after the workspace copy is deleted", async () => {
		useHome();
		const original = Buffer.from("original-image");
		const saved = await persistAttachment("image-2", "x.png", "test", async (temp) => {
			writeFileSync(temp, original);
		}, undefined, "image/png");
		const ref = {
			path: saved.path, sha256: saved.sha256, mediaType: "image/png", filename: "x.png", size: saved.size,
		};
		unlinkSync(saved.path);
		const out = await materializeAttachments(
			[{ id: "u2", role: "user", parts: [attachmentPart(ref)] }],
			new Set(["image"]),
		);
		expect((out[0]!.parts[0] as { url: string }).url).toBe(
			`data:image/png;base64,${original.toString("base64")}`,
		);
	});

	test("missing content-addressed blob logs an error and falls back", async () => {
		useHome();
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "x.png");
		writeFileSync(f, "pngdata");
		const sha256 = "a".repeat(64);
		const stream = new PassThrough();
		let output = "";
		stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
		setLogStream(stream as unknown as NodeJS.WriteStream);
		try {
			const out = await materializeAttachments(
				[{ id: "u3", role: "user", parts: [attachmentPart({
					path: f, sha256, mediaType: "image/png", filename: "x.png", size: 7,
				})] }],
				new Set(["image"]),
			);
			expect(out[0]!.parts[0]!.type).toBe("text");
			expect(output).toContain('"level":"error"');
			expect(output).toContain(sha256);
			expect(output).toContain(paths.attachmentBlobs());
		} finally {
			setLogStream(null);
			stream.end();
		}
	});

	test("legacy refs without sha256 keep reading the workspace file", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "x.png");
		writeFileSync(f, "first");
		const ref = { path: f, mediaType: "image/png", filename: "x.png", size: 5 };
		const message: Message = { id: "legacy", role: "user", parts: [attachmentPart(ref)] };
		const first = await materializeAttachments([message], new Set(["image"]));
		writeFileSync(f, "later");
		const second = await materializeAttachments([message], new Set(["image"]));
		expect((first[0]!.parts[0] as { url: string }).url).toContain(Buffer.from("first").toString("base64"));
		expect((second[0]!.parts[0] as { url: string }).url).toContain(Buffer.from("later").toString("base64"));
		unlinkSync(f);
		expect((await materializeAttachments([message], new Set(["image"])))[0]!.parts[0]!.type).toBe("text");
	});

	test("intake stores one content-addressed blob for inlinable media only", async () => {
		useHome();
		const bytes = Buffer.from("same-image");
		const save = (stem: string, mediaType: string) =>
			persistAttachment(stem, `${stem}.bin`, "test", async (temp) => {
				writeFileSync(temp, bytes);
			}, undefined, mediaType);
		const first = await save("first", "image/png");
		const second = await save("second", "image/png");
		expect(first.sha256).toBe(second.sha256);
		if (first.sha256 === undefined) throw new Error("image intake did not set sha256");
		expect(readdirSync(paths.attachmentBlobs())).toEqual([first.sha256]);
		const doc = await save("doc", "application/pdf");
		expect(doc.sha256).toBeUndefined();
		expect(readdirSync(paths.attachmentBlobs())).toEqual([first.sha256]);
		expect(readFileSync(join(paths.attachmentBlobs(), first.sha256))).toEqual(bytes);
	});

	test("a capable model gets the file part with the payload inline", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "x.png");
		writeFileSync(f, "pngdata");
		const out = await materializeAttachments([msg(f)], new Set(["text", "image"]));
		const p = out[0]!.parts[0]!;
		expect(p.type).toBe("file");
		expect((p as { mediaType: string }).mediaType).toBe("image/png");
		expect((p as { url: string }).url).toBe(
			`data:image/png;base64,${Buffer.from("pngdata").toString("base64")}`,
		);
	});

	test("an incapable model gets the path reference instead", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "x.png");
		writeFileSync(f, "pngdata");
		const out = await materializeAttachments([msg(f)], new Set(["text"]));
		const p = out[0]!.parts[0]!;
		expect(p.type).toBe("text");
		expect((p as { text: string }).text).toContain(f);
	});

	test("a hashless attachment that became a link out of the folder is not read", async () => {
		useHome();
		mkdirSync(paths.attachments(), { recursive: true });
		const outside = join(tmpDir("goblin-att-out-"), "private.png");
		writeFileSync(outside, "outside");
		const path = join(paths.attachments(), "later.png");
		symlinkSync(outside, path);
		const ref = { path, mediaType: "image/png", filename: "later.png", size: 7 };
		const message: Message = { id: "swapped", role: "user", parts: [attachmentPart(ref)] };
		const out = await materializeAttachments([message], new Set(["image"]));
		expect(out[0]!.parts[0]!.type).toBe("text");
		expect(JSON.stringify(out)).not.toContain(Buffer.from("outside").toString("base64"));
	});

	test("a missing attachment file degrades to the path reference", async () => {
		const out = await materializeAttachments(
			[msg(join(tmpDir("goblin-att-"), "gone.png"))],
			new Set(["text", "image"]),
		);
		expect(out[0]!.parts[0]!.type).toBe("text");
	});

	test("a non-ENOENT read failure degrades to the path reference too", async () => {
		// A directory stats fine but readFile throws EISDIR — the error
		// must degrade, not crash the turn.
		const out = await materializeAttachments(
			[msg(tmpDir("goblin-att-"))],
			new Set(["text", "image"]),
		);
		expect(out[0]!.parts[0]!.type).toBe("text");
	});

	test("a file that grew past the cap since intake degrades to the path reference", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "x.png");
		writeFileSync(f, "x".repeat(64));
		// ref.size says 4 — the recorded size is not authoritative.
		const out = await materializeAttachments([msg(f)], new Set(["image"]), 16);
		expect(out[0]!.parts[0]!.type).toBe("text");
	});

	test("each item is judged alone — no shared budget between attachments", async () => {
		const dir = tmpDir("goblin-att-");
		const a = join(dir, "a.png");
		const b = join(dir, "b.png");
		writeFileSync(a, "12345678");
		writeFileSync(b, "12345678");
		const m: Message = {
			id: "u4",
			role: "user",
			parts: [
				attachmentPart({ path: a, mediaType: "image/png", filename: "a.png", size: 8 }),
				attachmentPart({ path: b, mediaType: "image/png", filename: "b.png", size: 8 }),
			],
		};
		// Two items over the old whole-turn budget (16 with cap 10) — both
		// fit the per-item cap, so both inline. Cross-item budgets would
		// re-decide old parts when new ones arrive; that's the bug this
		// replaced.
		const out = await materializeAttachments([m], new Set(["image"]), 10);
		expect(out[0]!.parts[0]!.type).toBe("file");
		expect(out[0]!.parts[1]!.type).toBe("file");
	});

	test("an over-cap item degrades while a small one inlines — decisions are independent", async () => {
		const dir = tmpDir("goblin-att-");
		const old = join(dir, "old.png");
		const fresh = join(dir, "fresh.png");
		writeFileSync(old, "x".repeat(64));
		writeFileSync(fresh, "12345678");
		const history: Message[] = [
			{
				id: "u-old",
				role: "user",
				parts: [
					attachmentPart({ path: old, mediaType: "image/png", filename: "old.png", size: 64 }),
				],
			},
			{
				id: "u-new",
				role: "user",
				parts: [
					attachmentPart({ path: fresh, mediaType: "image/png", filename: "fresh.png", size: 8 }),
				],
			},
		];
		const out = await materializeAttachments(history, new Set(["image"]), 16);
		expect(out[1]!.parts[0]!.type).toBe("file");
		expect(out[0]!.parts[0]!.type).toBe("text");
	});

	test("cache stability — adding attachments never changes how old ones materialize", async () => {
		const dir = tmpDir("goblin-att-");
		const a = join(dir, "a.png");
		const b = join(dir, "b.png");
		writeFileSync(a, "pngdata");
		writeFileSync(b, "pngdata");
		const turn1: Message[] = [msg(a)];
		const turn2: Message[] = [
			...turn1,
			{
				id: "u2",
				role: "user",
				parts: [attachmentPart({ path: b, mediaType: "image/png", filename: "b.png", size: 7 })],
			},
		];
		const run1 = await materializeAttachments(turn1, new Set(["image"]));
		const run2 = await materializeAttachments(turn2, new Set(["image"]));
		// The old message renders byte-identically whether or not a new
		// attachment exists — the provider prefix stays cacheable.
		expect(JSON.stringify(run2[0])).toBe(JSON.stringify(run1[0]));
		// And repeated materialization of the same snapshot is identical —
		// the same history must produce the same request bytes every turn.
		const rerun = await materializeAttachments(turn2, new Set(["image"]));
		expect(JSON.stringify(rerun)).toBe(JSON.stringify(run2));
	});

	test("non-attachment parts pass through untouched", async () => {
		const m: Message = { id: "u2", role: "user", parts: [{ type: "text", text: "hi" }] };
		const out = await materializeAttachments([m], new Set(["image"]));
		expect(out[0]!.parts[0]).toEqual({ type: "text", text: "hi" });
	});

	test("a malformed attachment part degrades to the fallback reference", async () => {
		const bad: Message = {
			id: "u3",
			role: "user",
			parts: [{ type: ATTACHMENT_PART, data: { path: 123 } }],
		};
		const out = await materializeAttachments([bad], new Set(["image"]));
		expect(out[0]!.parts[0]!.type).toBe("text");
	});

	test("a model that can't consume audio gets the transcript, not the bare path", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "v.ogg");
		writeFileSync(f, "oggdata");
		const m: Message = {
			id: "u9",
			role: "user",
			parts: [
				attachmentPart({
					path: f,
					mediaType: "audio/ogg",
					filename: "v.ogg",
					size: 7,
					transcript: "call me back",
				}),
			],
		};
		const out = await materializeAttachments([m], new Set(["text"]));
		const p = out[0]!.parts[0]!;
		expect(p.type).toBe("text");
		expect((p as { text: string }).text).toContain("call me back");
	});

	test("an audio-capable model still gets the file part for a recording", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "v.ogg");
		writeFileSync(f, "oggdata");
		const m: Message = {
			id: "u10",
			role: "user",
			parts: [
				attachmentPart({
					path: f,
					mediaType: "audio/ogg",
					filename: "v.ogg",
					size: 7,
					transcript: "call me back",
					speech: true,
				}),
			],
		};
		const out = await materializeAttachments([m], new Set(["text", "audio"]));
		expect(out[0]!.parts[0]!.type).toBe("file");
	});

	test("attached audio never inlines — a hearing model gets the path, not a song's bytes", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "song.mp3");
		writeFileSync(f, "mp3data");
		const m: Message = {
			id: "u12",
			role: "user",
			parts: [
				attachmentPart({
					path: f,
					mediaType: "audio/mpeg",
					filename: "song.mp3",
					size: 7,
				}),
			],
		};
		const out = await materializeAttachments([m], new Set(["text", "audio"]));
		const p = out[0]!.parts[0]!;
		expect(p.type).toBe("text");
		expect((p as { text: string }).text).toContain(f);
	});

	test("the transcript also beats the path when the payload doesn't fit", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "v.ogg");
		writeFileSync(f, "x".repeat(64));
		const m: Message = {
			id: "u11",
			role: "user",
			parts: [
				attachmentPart({
					path: f,
					mediaType: "audio/ogg",
					filename: "v.ogg",
					size: 64,
					transcript: "call me back",
				}),
			],
		};
		// Capable model, but the file can't fit the per-item cap — the
		// transcript is still the better answer than a bare path.
		const out = await materializeAttachments([m], new Set(["audio"]), 16);
		const p = out[0]!.parts[0]!;
		expect(p.type).toBe("text");
		expect((p as { text: string }).text).toContain("call me back");
	});

	test("a failed intake transcription names itself to the model, not just the log", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "v.ogg");
		writeFileSync(f, "oggdata");
		const m: Message = {
			id: "u14",
			role: "user",
			parts: [
				attachmentPart({
					path: f,
					mediaType: "audio/ogg",
					filename: "v.ogg",
					size: 7,
					speech: true,
					transcriptionError: `auth.jsonl: no secret named "mimo"`,
				}),
			],
		};
		const out = await materializeAttachments([m], new Set(["text"]));
		const p = out[0]!.parts[0]!;
		expect(p.type).toBe("text");
		const text = (p as { text: string }).text;
		expect(text).toContain(`transcription failed: auth.jsonl: no secret named "mimo".`);
		expect(text).toContain("Read it with bash.");
	});

	test("a transcript still wins over a recorded failure", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "v.ogg");
		writeFileSync(f, "oggdata");
		const m: Message = {
			id: "u15",
			role: "user",
			parts: [
				attachmentPart({
					path: f,
					mediaType: "audio/ogg",
					filename: "v.ogg",
					size: 7,
					transcript: "call me back",
					transcriptionError: "a later segment threw",
				}),
			],
		};
		const out = await materializeAttachments([m], new Set(["text"]));
		const text = (out[0]!.parts[0] as { text: string }).text;
		expect(text).toContain("call me back");
		expect(text).not.toContain("transcription failed");
	});

	test(`${ATTACHMENT_PART} round-trips through stored JSON shape`, async () => {
		// The stored part is plain JSON — what comes back from SQLite must
		// materialize the same way as the in-memory object.
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "x.png");
		writeFileSync(f, "pngdata");
		const stored = JSON.parse(JSON.stringify(msg(f))) as Message;
		const out = await materializeAttachments([stored], new Set(["image"]));
		expect(out[0]!.parts[0]!.type).toBe("file");
	});

	test("an assistant delivery record stays a reference, never a provider file payload", async () => {
		const dir = tmpDir("goblin-att-");
		const f = join(dir, "generated.png");
		writeFileSync(f, "pngdata");
		const delivered: Message = {
			id: "a-media",
			role: "assistant",
			parts: [
				attachmentPart({
					path: f,
					mediaType: "image/png",
					filename: "generated.png",
					size: 7,
				}),
			],
		};
		const out = await materializeAttachments(
			[delivered],
			new Set(["text", "image", "file"]),
			1024,
			() => true,
		);
		expect(out[0]!.parts[0]!.type).toBe(ATTACHMENT_PART);
	});
});

test("a very long file name is shortened and keeps its extension", async () => {
	useHome();
	const saved = await persistAttachment(
		"a1b2c3d4-0000-4000-8000-000000000000",
		`${"report ".repeat(40)}.pdf`,
		"upload",
		(temp) => writeFile(temp, "x"),
	);
	expect(saved.path.endsWith(".pdf")).toBe(true);
	expect(readFileSync(saved.path, "utf8")).toBe("x");
});

test("documents stay a path reference even when model and pipe accept them", async () => {
	const dir = tmpDir("goblin-att-");
	const f = join(dir, "doc.pdf");
	writeFileSync(f, "pdfbytes");
	const history: Message[] = [
		{
			id: "u1",
			role: "user",
			parts: [
				attachmentPart({ path: f, mediaType: "application/pdf", filename: "doc.pdf", size: 8 }),
				attachmentPart({ path: f, mediaType: "text/plain", filename: "a.txt", size: 8 }),
			],
		},
	];
	const out = await materializeAttachments(
		history,
		new Set(["text", "pdf", "file"]),
		1024,
		() => true,
	);
	for (const part of out[0]!.parts) {
		expect(part.type).toBe("text");
		expect((part as { text: string }).text).toContain(f);
	}
});

describe("what an attachment may not do", () => {
	const png = (temp: string) => writeFile(temp, "png-bytes");

	test("an upload name can not choose where the file lands", async () => {
		useHome();
		await expect(persistAttachment("a/../../up", "x.png", "test", png)).rejects.toThrow();
		const saved = await persistAttachment("s1", "../../x.png", "test", png);
		expect(saved.path.startsWith(`${paths.attachments()}/`)).toBe(true);
		expect(saved.path.slice(paths.attachments().length + 1)).not.toContain("/");
	});

	test("only paths under the attachments folder count as stored attachments", () => {
		useHome();
		mkdirSync(paths.attachments(), { recursive: true });
		expect(isStoredAttachmentPath(join(paths.attachments(), "gone-later.png"))).toBe(true);
		expect(isStoredAttachmentPath(`${paths.attachments()}-other/x.png`)).toBe(false);
		expect(isStoredAttachmentPath(join(paths.attachments(), "..", "x.png"))).toBe(false);
		expect(isStoredAttachmentPath(paths.attachments())).toBe(false);
	});

	test("a failed download leaves no half file behind", async () => {
		useHome();
		await expect(
			persistAttachment("s2", "x.png", "test", async (temp) => {
				await writeFile(temp, "half");
				throw new Error("connection lost");
			}),
		).rejects.toThrow("connection lost");
		expect(readdirSync(paths.attachments())).toEqual([]);
	});

	test("an image too big to inline gets no second stored copy", async () => {
		useHome();
		const saved = await persistAttachment(
			"s3",
			"big.png",
			"test",
			(temp) => writeFile(temp, Buffer.alloc(INLINE_ITEM_MAX_BYTES + 1)),
			undefined,
			"image/png",
		);
		expect(saved.sha256).toBeUndefined();
	});

	test("a transport that can not carry the media gets the path, not the bytes", async () => {
		useHome();
		const saved = await persistAttachment("s4", "x.png", "test", png);
		const out = await materializeAttachments(
			[msg(saved.path, saved.size)],
			new Set(["image"]),
			INLINE_ITEM_MAX_BYTES,
			() => false,
		);
		expect(out[0]!.parts[0]).toMatchObject({ type: "text" });
	});

	test("a stored copy whose bytes changed is not sent", async () => {
		useHome();
		const saved = await persistAttachment("s5", "x.png", "test", png, undefined, "image/png");
		const sha256 = saved.sha256!;
		unlinkSync(join(paths.attachmentBlobs(), sha256));
		writeFileSync(join(paths.attachmentBlobs(), sha256), "swapped bytes");
		const out = await materializeAttachments(
			[
				{
					id: "u1",
					role: "user",
					parts: [
						attachmentPart({ path: saved.path, sha256, mediaType: "image/png", filename: "x.png", size: saved.size }),
					],
				},
			],
			new Set(["image"]),
		);
		expect(out[0]!.parts[0]).toMatchObject({ type: "text" });
		expect(JSON.stringify(out)).not.toContain(Buffer.from("swapped bytes").toString("base64"));
	});
});
