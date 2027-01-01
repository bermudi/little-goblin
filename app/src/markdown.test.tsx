import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown, NoteConversationContext, shortColumns } from "./markdown.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

// Static markup only — guards the render contract (which elements a
// block shape produces), not React behavior.

describe("Markdown", () => {
	test("paragraphs split on blank lines and soft-wrapped lines join", () => {
		const html = renderToStaticMarkup(<Markdown text={"first para\nsecond line\n\nsecond para"} />);
		expect(html.match(/<p>/g)?.length).toBe(2);
		expect(html).toContain("first para\nsecond line");
	});

	test("inline chip tokens render in markdown text and as labels in code", () => {
		const chip = <span data-chip="0">Budget</span>;
		const token = "\uE0000\uE001";
		const html = renderToStaticMarkup(
			<Markdown
				text={`before **${token}** after and \`${token}\`\n\n\`\`\`\n${token} ${"\uE0009\uE001"}\n\`\`\``}
				chips={[chip]}
				chipLabels={["[Budget]"]}
			/>,
		);
		expect(html).toContain(`<strong><span data-chip="0">Budget</span></strong>`);
		expect(html).toContain("<code>[Budget]</code>");
		expect(html).toContain("[Budget] ");
		expect(html).not.toContain("9");
	});

	test("only literal characters are substituted in link destinations", () => {
		const html = renderToStaticMarkup(
			<Markdown
				text={"https://example.org/a\uE0000\uE001b\n\n[ref](https://example.org/\uE0001\uE001)"}
				chips={["_", <span key="file">Private file</span>]}
				chipLabels={["_", "Private file"]}
			/>,
		);
		expect(html).toContain('href="https://example.org/a_b"');
		expect(html).not.toContain("Private file");
	});

	test("an attachment on a quoted line still shows, and reads as its label in quoted code", () => {
		const token = "\uE0000\uE001";
		const html = renderToStaticMarkup(
			<Markdown
				text={`> see ${token}\n>\n> \`${token}\``}
				chips={[<span data-chip="0">Budget</span>]}
				chipLabels={["[Budget]"]}
			/>,
		);
		expect(html).toContain(`see <span data-chip="0">Budget</span>`);
		expect(html).toContain("<code>[Budget]</code>");
		expect(html).not.toContain("\uE000");
	});

	test("headings, hr, and blockquotes render as their own blocks", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"# Title\n\n> a quote\n> still quoted\n\n---\n\ntail"} />,
		);
		expect(html).toContain('class="md-h"');
		expect(html).toContain("Title");
		expect(html).toContain("<blockquote");
		expect(html).toContain("a quote");
		expect(html).toContain('class="md-hr"');
	});

	test("a GitHub alert quote renders titled, a plain quote stays plain", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"> [!WARNING]\n> mind the gap\n\n> [!nope]\n> just a quote"} />,
		);
		expect(html).toContain('class="md-quote md-alert md-alert-warning"');
		expect(html).toContain("Warning</div>");
		expect(html).toContain("mind the gap");
		expect(html).not.toContain("[!WARNING]");
		expect(html).toContain("[!nope]");
	});

	test("bullets, ordered items, and checkboxes nest by indent", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"- one\n  - nested\n- [x] done\n- [ ] todo\n\n1. first\n2. second"} />,
		);
		expect(html).toContain("<ul");
		expect(html).toContain("<ol");
		expect(html).toContain("☑");
		expect(html).toContain("☐");
		expect(html).toContain("nested");
	});

	test("a pipe table renders header and rows inside the scroll wrapper", () => {
		const html = renderToStaticMarkup(<Markdown text={"| a | b |\n|---|---|\n| 1 | 2 |"} />);
		expect(html).toContain('class="md-tablewrap"');
		expect(html).toContain("<table");
		expect(html).toContain(">a</th>");
		expect(html).toContain(">1</td>");
	});

	// A pasted ╔═╗ table is alignment-dependent art — the mid-rule
	// names the first band the header, and a cell the drawing wrapped
	// across physical lines rejoins. An unclosed tail (no bottom
	// border) still parses.
	test("a box-drawn table renders as a real table, wrapped cells rejoined", () => {
		const html = renderToStaticMarkup(
			<Markdown
				text={[
					" ┌────────┬───────┐",
					" │ Name   │ Note  │",
					" ├────────┼───────┤",
					" │ a      │ one   │",
					" │        │ two   │",
					" ├────────┼───────┤",
					" │ b      │ three │",
				].join("\n")}
			/>,
		);
		expect(html).toContain('class="md-tablewrap"');
		expect(html).toContain(">Name</th>");
		expect(html).toContain(">Note</th>");
		expect(html).toContain(">one two</td>");
		expect(html).toContain(">three</td>");
	});

	test("a box table without a mid rule renders rows without a header", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"┌───┬───┐\n│ a │ b │\n│ 1 │ 2 │\n└───┴───┘"} />,
		);
		expect(html).toContain('class="md-tablewrap"');
		expect(html).not.toContain("<th");
		expect(html).toContain(">a</td>");
		expect(html).toContain(">2</td>");
	});

	test("box art that is not a table keeps its fixed-width shape in a fence", () => {
		const html = renderToStaticMarkup(<Markdown text={"tree\n├── a.ts\n└── b.ts"} />);
		expect(html).toContain("codeblock");
		expect(html).toContain("├── a.ts");
		expect(html).not.toContain("<table");
	});

	test("a lone box-char line stays prose", () => {
		const html = renderToStaticMarkup(<Markdown text={"a ── b\nplain line"} />);
		expect(html).toContain("<p>");
		expect(html).not.toContain("codeblock");
		expect(html).not.toContain("<table");
	});

	// A status bar's top+bottom borders arrive as stroke-only lines —
	// verbatim screen capture the transcript must not echo back as
	// paragraphs of dash glyphs.
	test("a pure box-stroke line is a drawn rule, its band collapses to one", () => {
		const rule = "─".repeat(60);
		const html = renderToStaticMarkup(
			<Markdown text={`Error: Retry failed after 5 attempts\n\n${rule}\n\n${rule}\nstatus line`} />,
		);
		expect(html.match(/class="md-hr"/g)?.length).toBe(1);
		expect(html).toContain("status line");
		expect(html).toContain("Retry failed");
		expect(html).not.toContain(rule);
	});

	test("a drawn rule inside a box run still keeps the table shape", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"┌───┬───┐\n│ a │ b │\n├───┼───┤\n│ 1 │ 2 │\n└───┴───┘"} />,
		);
		expect(html).toContain('class="md-tablewrap"');
		expect(html).toContain(">2</td>");
	});

	// Delegation and program notices open with a machinery tag line —
	// machine speech that must read as an envelope, not transcript prose.
	test("a machinery tag line renders fenced, following prose stays text", () => {
		const html = renderToStaticMarkup(
			<Markdown
				text={
					'[delegation: #4 whistle-digest-check · done]\n\n<event source="delegation">\n# Report\n\nbody text'
				}
			/>,
		);
		expect(html).toContain('class="codeblock-lang">status');
		expect(html).toContain("[delegation: #4 whistle-digest-check · done]");
		expect(html).not.toContain("<p>[delegation:");
		expect(html).toContain('class="md-h"');
		expect(html).toContain("body text");
	});

	test("a program tag fences alone and its charter paragraph continues", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"[program: digest · trigger: cron 0 9 * * *]\nRun the digest."} />,
		);
		expect(html).toContain('class="codeblock-lang">status');
		expect(html).toContain("Run the digest.");
		expect(html).toContain("<p>Run the digest.</p>");
	});

	test("a bracket line that is not machinery stays a paragraph", () => {
		const html = renderToStaticMarkup(<Markdown text={"[see this](https://example.com) link"} />);
		expect(html).not.toContain("codeblock");
		expect(html).toContain("<p>");
	});

	test("fenced code highlights a known language and labels it", () => {
		const html = renderToStaticMarkup(<Markdown text={"```python\ndef f():\n    return 1\n```"} />);
		expect(html).toContain('class="codeblock-lang">python');
		expect(html).toContain("hljs-keyword");
	});

	test("links and code inside bold, italic and link text render, not as raw markup", () => {
		const html = renderToStaticMarkup(
			<Markdown
				text={"**[Docs](https://example.com/d)** and **`bun test`** and *see https://example.com/e now* and [the `run` step](https://example.com/r)"}
			/>,
		);
		expect(html).toContain('<strong><a href="https://example.com/d" target="_blank" rel="noreferrer">Docs</a></strong>');
		expect(html).toContain("<strong><code>bun test</code></strong>");
		expect(html).toContain('<a href="https://example.com/e" target="_blank" rel="noreferrer">https://example.com/e</a> now</em>');
		expect(html).toContain('<a href="https://example.com/r" target="_blank" rel="noreferrer">the <code>run</code> step</a>');
	});

	test("an address used as link text stays one link", () => {
		const html = renderToStaticMarkup(<Markdown text={"[https://example.com](https://example.com)"} />);
		expect(html.match(/<a /g)?.length).toBe(1);
	});

	test("an unknown fence tag stays plain, code intact", () => {
		const html = renderToStaticMarkup(<Markdown text={"```notalang\n<raw> & stuff\n```"} />);
		expect(html).toContain('class="codeblock-lang">notalang');
		expect(html).not.toContain("hljs-keyword");
		expect(html).toContain("&lt;raw&gt;");
	});

	test("strikethrough and markdown-in-cells render inline", () => {
		const html = renderToStaticMarkup(<Markdown text={"~~gone~~ and **bold**"} />);
		expect(html).toContain("<s>gone</s>");
		expect(html).toContain("<strong>bold</strong>");
	});

	// A note fence mid-stream is a prefix — appending it now would
	// save content the chunks after it silently drop. Once the reply
	// settles (or lands from history) the prefix is all there is, so
	// the affordance shows even without the closing fence.
	test("an unclosed note fence withholds the affordance only while streaming", () => {
		const streaming = renderToStaticMarkup(<Markdown text={"```note\npartial body"} streaming />);
		expect(streaming).toContain("note-card");
		expect(streaming).toContain("partial body");
		expect(streaming).not.toContain("note-card-append");
		// Settled — the default for callers with no stream. The card's
		// truncated body is final, so the affordance appears anyway.
		const settled = renderToStaticMarkup(<Markdown text={"```note\npartial body"} />);
		expect(settled).toContain("note-card-append");
		// A closed fence shows it even mid-stream.
		const closed = renderToStaticMarkup(<Markdown text={"```note\nfull body\n```"} streaming />);
		expect(closed).toContain("note-card-append");
	});
	test("an unfinished titled note hides append until its message settles", () => {
		const text = '```note title="Draft"\nsome body';
		const live = renderToStaticMarkup(<Markdown text={text} streaming />);
		expect(live).toContain("note-card");
		expect(live).not.toContain("note-card-append");
		expect(renderToStaticMarkup(<Markdown text={text} />)).toContain("note-card-append");
	});

	test("a shorter fence inside a four-backtick note never enables append mid-stream", () => {
		const text = "````note\nkeep this\n```\ninner triple\n";
		const live = renderToStaticMarkup(<Markdown text={text} streaming />);
		expect(live).toContain("note-card");
		expect(live).not.toContain("note-card-append");
		const closed = renderToStaticMarkup(<Markdown text={`${text}\n\`\`\`\``} streaming />);
		expect(closed).toContain("note-card-append");
		expect(closed).toContain("inner triple");
	});

	test("a completed four-backtick note holds triple-backtick code intact", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"````note\nkeep this\n```\ninner code\n```\ntail of note\n````"} />,
		);
		expect(html).toContain("note-card");
		expect(html).toContain("keep this");
		expect(html).toContain("inner code");
		expect(html).toContain("tail of note");
	});

	test("clipFences caps a fence over 20 lines with a show-all tail", () => {
		const body = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
		const html = renderToStaticMarkup(<Markdown text={`\`\`\`text\n${body}\n\`\`\``} clipFences />);
		expect(html).toContain('class="clip"');
		expect(html).toContain("max-height");
		expect(html).toContain("codeblock-fade");
		expect(html).toContain("Show all 30 lines");
		// The clip is visual — the pre still carries every line.
		expect(html).toContain("line 30");
	});

	test("clipFences leaves fences at the threshold whole", () => {
		const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
		const html = renderToStaticMarkup(<Markdown text={`\`\`\`\n${body}\n\`\`\``} clipFences />);
		expect(html).not.toContain("codeblock-more");
		expect(html).not.toContain('class="clip"');
	});

	test("a long fence stays whole without clipFences — model output is untouched", () => {
		const body = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
		const html = renderToStaticMarkup(<Markdown text={`\`\`\`text\n${body}\n\`\`\``} />);
		expect(html).not.toContain("codeblock-more");
		expect(html).not.toContain('class="clip"');
	});

	// Column width policy is decided from content, never position: a
	// column is nowrap only if every cell (header included) is short.
	test("shortColumns classifies columns by content, not position", () => {
		const prose = "Latest (Aug 2026). Same base as 5.2, post-training boost.";
		expect(shortColumns(["Model", "Price", "Notes"], [["GLM-5.3", "$1.40 / $4.40", prose]])).toEqual([
			true,
			true,
			false,
		]);
		// Prose first: the short columns after it stay short.
		expect(shortColumns(["Notes", "Id"], [[prose, "a1"]])).toEqual([false, true]);
		// One long cell anywhere makes the whole column wrap.
		expect(shortColumns(null, [["a"], ["x".repeat(60)]])).toEqual([false]);
		// Link targets and markers don't count toward the width.
		expect(shortColumns(null, [["[docs](https://example.com/a/very/long/path/that/goes/on)"]])).toEqual([true]);
		// Ragged rows: a missing cell is empty, not long.
		expect(shortColumns(["a", "b"], [["1"]])).toEqual([true, true]);
	});

	test("a table marks short columns nowrap and leaves prose columns wrapping", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"| id | note |\n|---|---|\n| a1 | " + "word ".repeat(12) + " |"} />,
		);
		expect(html).toContain('<th class="md-nw">id</th>');
		expect(html).toContain('<td class="md-nw">a1</td>');
		expect(html).toMatch(/<th>note<\/th>/);
	});

	test("numbered items split by blank lines or code keep counting", () => {
		const loose = renderToStaticMarkup(<Markdown text={"1. one\n\n2. two\n\n3. three"} />);
		expect(loose.match(/<ol/g)).toHaveLength(1);
		expect(loose.match(/<li/g)).toHaveLength(3);
		const split = renderToStaticMarkup(<Markdown text={"1. one\n\n```\nx\n```\n\n2. two"} />);
		expect(split).toContain('<ol class="md-list" start="2">');
		const mixed = renderToStaticMarkup(<Markdown text={"- a\n\n1. b"} />);
		expect(mixed).toContain("<ul");
		expect(mixed).toContain("<ol");
	});

	test("an indented or tilde code fence is a code block", () => {
		const nested = renderToStaticMarkup(<Markdown text={"1. Step\n\n   ```bash\n   npm i\n     --save\n   ```\n2. next"} />);
		expect(nested).toContain('class="codeblock-lang">bash');
		expect(nested).not.toContain("``");
		expect(nested).not.toContain("   npm");
		const tilde = renderToStaticMarkup(<Markdown text={"~~~notalang\n```\nx = 1\n~~~\nafter"} />);
		expect(tilde).toContain('class="codeblock-lang">notalang');
		expect(tilde).toContain("<p>after</p>");
		const inner = renderToStaticMarkup(<Markdown text={"```\n    ```\nstill code\n```"} />);
		expect(inner).not.toContain("<p>");
	});

	test("a link leaves the sentence's punctuation out and keeps paired parentheses", () => {
		const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);
		const href = (text: string) => [...html(text).matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
		expect(href("See https://example.com/page.")).toEqual(["https://example.com/page"]);
		expect(html("See https://example.com/page.")).toContain("</a>.</p>");
		expect(href("(https://example.com/a), then https://example.com/b?x=1!")).toEqual(["https://example.com/a", "https://example.com/b?x=1"]);
		expect(href("看 https://example.com/页。然后")).toEqual(["https://example.com/页"]);
		expect(href("https://en.wikipedia.org/wiki/Foo_(bar)")).toEqual(["https://en.wikipedia.org/wiki/Foo_(bar)"]);
		expect(href("[w](https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual(["https://en.wikipedia.org/wiki/Foo_(bar)"]);
		expect(html("[w](https://en.wikipedia.org/wiki/Foo_(bar))")).toContain(">w</a></p>");
	});

	test("a heading keeps the # that belongs to its last word", () => {
		expect(renderToStaticMarkup(<Markdown text={"## Intro to C#"} />)).toContain(">Intro to C#</h3>");
		expect(renderToStaticMarkup(<Markdown text={"## Closed ##"} />)).toContain(">Closed</h3>");
	});

	test("an escaped pipe stays inside its table cell", () => {
		const html = renderToStaticMarkup(<Markdown text={"| cmd | n |\n|---|---|\n| `a \\| b` | 2 |\n| x \\|"} />);
		expect(html).toContain("<code>a | b</code>");
		expect(html.match(/<td/g)).toHaveLength(3);
		expect(html).toContain(">x |</td>");
	});

	test("underscores inside a name in any script are not italics", () => {
		const html = renderToStaticMarkup(<Markdown text={"мой_файл_тут and é_x_é, but _да_"} />);
		expect(html).toContain("мой_файл_тут and é_x_é");
		expect(html).toContain("<em>да</em>");
	});
});

describe("Markdown block shapes that stay plain", () => {
	test("a note fence with an unknown label, or where cards are off, is code", () => {
		const unknown = renderToStaticMarkup(<Markdown text={"```note to self\nbread\n```"} />);
		const off = renderToStaticMarkup(<Markdown text={"```note\nbread\n```"} allowNoteCards={false} />);
		for (const html of [unknown, off]) {
			expect(html).toContain('class="codeblock"');
			expect(html).not.toContain("note-card");
		}
	});

	test("a drawn box with a spanning cell stays fixed-width art", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"┌────┬────┐\n│ a  │ b  │\n├────┼────┤\n│ spans   │\n└────┴────┘"} />,
		);
		expect(html).not.toContain("<table");
		expect(html).toContain("spans");
	});

	test("a cell wrapped by the drawing rejoins its row", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"┌──────┬───────┐\n│ name │ long  │\n│      │ story │\n└──────┴───────┘"} />,
		);
		expect(html.match(/<tr>/g)?.length).toBe(1);
		expect(html).toContain("long story");
	});
});

describe("note card", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let posts: { url: string; body: unknown }[];
	let lists: { q: string; resolve: (res: Response) => void }[];
	let holdLists: boolean;
	let listFails: boolean;
	let writeFails: boolean;
	let holdWrites: boolean;
	const realFetch = globalThis.fetch;

	const note = (id: string, title: string) => ({ id, title });
	const listOf = (...rows: ReturnType<typeof note>[]) => Response.json({ notes: rows, truncated: false });

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app" });
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			...sdkDomGlobals(win),
		] as const) {
			if (!(name in globalThis)) installed.push(name);
			Reflect.set(globalThis, name, value);
		}
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		posts = [];
		lists = [];
		holdLists = false;
		listFails = false;
		writeFails = false;
		holdWrites = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (init?.method === "POST") {
				posts.push({ url, body: JSON.parse(String(init.body)) as unknown });
				if (holdWrites) return new Promise<Response>(() => {});
				return Promise.resolve(
					writeFails ? Response.json({ error: "note is archived" }, { status: 409 }) : Response.json(note("n-new", "List ideas")),
				);
			}
			const q = new URL(url, "http://localhost").searchParams.get("q") ?? "";
			if (holdLists) return new Promise<Response>((resolve) => lists.push({ q, resolve }));
			return Promise.resolve(listFails ? new Response("no", { status: 500 }) : listOf(note("n-1", "Shopping")));
		}) as typeof fetch;
	});

	afterEach(async () => {
		if (root !== null) {
			await act(async () => root?.unmount());
			root = null;
		}
		await win.happyDOM.close();
		globalThis.fetch = realFetch;
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
	});

	const settle = (ms = 0) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
	const searched = () => settle(230);
	const press = async (el: Element | null | undefined) => {
		expect(el).toBeTruthy();
		await act(async () => (el as HTMLElement).click());
		await settle();
	};
	const row = (label: string) =>
		[...container.querySelectorAll(".note-pick [role=option] button")].find((b) => b.textContent === label);
	const search = async (value: string) => {
		const input = container.querySelector(".note-pick input") as HTMLInputElement;
		await act(async () => {
			input.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set?.call(input, value);
			input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event);
		});
		await searched();
	};
	const open = async (text: string, onOpenNote?: (id: string) => void) => {
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<NoteConversationContext value="app/chat">
					<Markdown text={text} onOpenNote={onOpenNote} />
				</NoteConversationContext>,
			);
		});
		await press(container.querySelector(".note-card-append"));
		await searched();
	};

	test("a new note carries the card's title, text and chat, and opens from the card", async () => {
		const opened: string[] = [];
		await open('```note title="List ideas"\nbread\n```', (id) => void opened.push(id));
		await press(row("New note “List ideas”"));
		expect(posts).toEqual([
			{ url: "/api/app/notes", body: { title: "List ideas", body: "bread", conversation: "app/chat" } },
		]);
		const status = container.querySelector(".note-card-status")!;
		expect(status.textContent).toContain("Created");
		await press(status.querySelector("button"));
		expect(opened).toEqual(["n-new"]);
	});

	test("a blank title counts as none", async () => {
		await open('```note title=" "\nbread\n```');
		await press(row("New note"));
		expect(posts[0]?.body).toMatchObject({ title: "untitled" });
	});

	test("a refused write says why, for a new note and for an append", async () => {
		writeFails = true;
		await open("```note\nbread\n```");
		await press(row("Shopping"));
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("note is archived");
		await press(row("New note"));
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("note is archived");
		expect(container.querySelector(".note-card-status")).toBeNull();
	});

	test("a second press while the first write runs adds nothing", async () => {
		holdWrites = true;
		await open("```note\nbread\n```");
		await press(row("Shopping"));
		await press(row("Shopping"));
		await press(row("New note"));
		expect(posts).toHaveLength(1);
	});

	test("Enter on an empty search writes nothing", async () => {
		await open("```note\nbread\n```");
		const input = container.querySelector(".note-pick input")!;
		for (const key of ["ArrowDown", "Enter"]) {
			await act(async () => {
				input.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event);
			});
			await settle();
		}
		expect(posts).toEqual([]);
	});

	test("a list that fails says so", async () => {
		listFails = true;
		await open("```note\nbread\n```");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Couldn't list notes.");
	});

	test("a slow answer to an earlier search does not replace the newer one", async () => {
		holdLists = true;
		await open("```note\nbread\n```");
		await search("milk");
		expect(lists.map((l) => l.q)).toEqual(["", "milk"]);
		await act(async () => lists[1]!.resolve(listOf(note("n-2", "Milk run"))));
		await settle();
		await act(async () => lists[0]!.resolve(listOf(note("n-1", "Shopping"))));
		await settle();
		expect(row("Milk run")).toBeTruthy();
		expect(row("Shopping")).toBeUndefined();
	});
});
