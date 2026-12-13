import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { durableWriteFile } from "../../durable.ts";
import { log } from "../../log.ts";
import { resolvePath, unicodeTwin, writeThroughTarget } from "./paths.ts";

export const writeFileTool = (
	cwd: string,
	onWrite?: (abs: string) => void,
	recordSource?: (abs: string, content: string) => void,
) =>
	defineTool({
		description:
			"Write a file, replacing it entirely. Durable write (tmp + fsync + rename); parent directories are created. Leaf symlinks are followed to the file they manage.",
		input: z.object({
			path: z.string().describe("File path, relative to the working directory or absolute"),
			content: z.string(),
		}),
		execute: async ({ path, content }) => {
			const abs = resolvePath(cwd, path);
			const target = unicodeTwin(abs) ?? abs;
			const through = writeThroughTarget(target);
			if ("error" in through) return { error: through.error };
			const file = through.target;
			if (file !== target) log.info("write_through_symlink", { requested: target, resolved: file });
			mkdirSync(dirname(file), { recursive: true });
			durableWriteFile(file, content);
			onWrite?.(target);
			recordSource?.(file, content);
			return { path: file, bytes: Buffer.byteLength(content) };
		},
	});
