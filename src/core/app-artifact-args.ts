import path from "node:path";
import { z } from "zod";
import { MAX_TEXT_BYTES } from "../client-protocol/index.js";

export const artifactArgs = z.object({ path: z.string().min(1).max(4096).refine(path.isAbsolute), kind: z.enum(["file", "image", "audio", "video"]), caption: z.string().max(12_000).optional() }).strict();
export const batchArgs = z.object({ artifacts: z.array(artifactArgs).min(1).max(50), caption: z.string().max(12_000).optional() }).strict()
  .refine((batch) => Buffer.byteLength(JSON.stringify([batch.caption ?? "", ...batch.artifacts.map((file) => file.caption ?? "")])) <= MAX_TEXT_BYTES, "Combined encoded captions exceed 200 KiB");

type AppArtifactArgs = z.infer<typeof artifactArgs>;
type AppBatchArgs = z.infer<typeof batchArgs>;

export type BackgroundArtifactCall = {
  name: "app_send_file"; arguments: AppArtifactArgs; callId: string;
} | {
  name: "app_send_batch"; arguments: AppBatchArgs; callId: string;
};

export function parseBackgroundArtifactCall(name: string, args: unknown, callId: string): BackgroundArtifactCall | undefined {
  if (name === "app_send_file") {
    const parsed = artifactArgs.safeParse(args);
    if (parsed.success) return { name, arguments: parsed.data, callId };
  } else if (name === "app_send_batch") {
    const parsed = batchArgs.safeParse(args);
    if (parsed.success) return { name, arguments: parsed.data, callId };
  }
}

export function backgroundArtifactPaths(calls: readonly BackgroundArtifactCall[]): string[] {
  const paths: string[] = [];
  for (const call of calls) {
    if (call.name === "app_send_file") paths.push(call.arguments.path);
    else if (call.name === "app_send_batch") for (const artifact of call.arguments.artifacts) paths.push(artifact.path);
  }
  return paths;
}
