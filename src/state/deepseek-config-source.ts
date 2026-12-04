import { z } from "zod";

export const deepseekConfigSourceSchema = z.enum(["web", "desktop"]);
export type DeepSeekConfigSource = z.infer<typeof deepseekConfigSourceSchema>;
