import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { durableWriteFile } from "../../durable.ts";
import { log } from "../../log.ts";
import { resolveWriteTarget } from "./paths.ts";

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
			const through = resolveWriteTarget(cwd, path);
			if ("error" in through) return { error: through.error };
			const file = through.target;
			if (file !== through.requested) log.info("write_through_symlink", { requested: through.requested, resolved: file });
			mkdirSync(dirname(file), { recursive: true });
			durableWriteFile(file, content);
			onWrite?.(through.requested);
			recordSource?.(file, content);
			return { path: file, bytes: Buffer.byteLength(content) };
		},
	});
