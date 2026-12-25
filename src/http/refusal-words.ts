import { z } from "zod";

const written = new Set<string>();

export function forPerson(words: string): string {
	written.add(words);
	return words;
}

export function refusalText(error: z.ZodError): string {
	return error.issues.find((issue) => written.has(issue.message))?.message ?? z.prettifyError(error);
}
