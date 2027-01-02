import { z } from "zod";

export const passId = z.string().max(256).regex(/^[A-Za-z0-9_-]{16,256}={0,2}$/);
