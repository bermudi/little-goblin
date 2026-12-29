import { z } from "zod";

export const shapeRefSchema = z.object({ id: z.string(), name: z.string() });
export type ShapeRef = z.infer<typeof shapeRefSchema>;

const outputSchema = z.object({ shown: shapeRefSchema });

export function shapeOf(output: unknown): ShapeRef | null {
	const parsed = outputSchema.safeParse(output);
	return parsed.success ? parsed.data.shown : null;
}
