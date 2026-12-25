import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { durableWriteFile } from "../../durable.ts";
import { log } from "../../log.ts";
import { resolveWriteTarget } from "./paths.ts";
import { byteOrderMarkOf, readTextFile } from "./read.ts";

export const editFileTool = (
	cwd: string,
	onWrite?: (abs: string) => void,
	recordSource?: (abs: string, content: string, priorContent?: string) => void,
) =>
	defineTool({
		description:
			"Replace exact text in a file. old_string must match uniquely unless replace_all is set. Leaf symlinks are followed to the file they manage.",
		input: z.object({
			path: z.string().describe("File path, relative to the working directory or absolute"),
			old_string: z.string().min(1),
			new_string: z.string(),
			replace_all: z.boolean().optional(),
		}),
		execute: async ({ path, old_string, new_string, replace_all }) => {
			const through = resolveWriteTarget(cwd, path);
			if ("error" in through) return { error: through.error };
			const file = through.target;
			if (file !== through.requested) log.info("edit_through_symlink", { requested: through.requested, resolved: file });
			const read = readTextFile(file, path);
			if ("error" in read) return read;
			const text = read.text;
			const windowsLines = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
			const lineEnds = (value: string): string => windowsLines ? value.replace(/\r?\n/g, "\r\n") : value;
			const search = lineEnds(old_string);
			const replacement = lineEnds(new_string);
			const count = text.split(search).length - 1;
			if (count === 0) {
				return { error: `old_string not found in ${path}` };
			}
			if (count > 1 && !replace_all) {
				return {
					error: `old_string matches ${count} times in ${path}; set replace_all or make it unique`,
				};
			}
			const next = replace_all
				? text.split(search).join(replacement)
				: text.replace(search, () => replacement);
			const preserved = replace_all
				? text.split(search).join("")
				: text.slice(0, text.indexOf(search)) +
					text.slice(text.indexOf(search) + search.length);
			const mark = byteOrderMarkOf(read);
			durableWriteFile(file, mark + next);
			onWrite?.(through.requested);
			recordSource?.(file, mark + next, preserved.length > 0 ? mark + text : undefined);
			return { path: file, replaced: replace_all ? count : 1 };
		},
	});
