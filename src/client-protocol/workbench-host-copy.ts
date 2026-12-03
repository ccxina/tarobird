import { z } from "zod";
import { WORKBENCH_MARKDOWN_BYTES } from "./workbench.js";

export const WORKBENCH_HOST_COPY_CAPABILITY = "workbench.host-copy.v1";
export const WORKBENCH_BOARD_BYTES = 32 * 1024 * 1024;
export const WORKBENCH_SCENE_BYTES = 2 * 1024 * 1024;
export const WORKBENCH_HOST_COPY_BODY_BYTES = WORKBENCH_BOARD_BYTES + 4096;
export const workbenchHostCopyId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const jsonObject = z.record(z.string(), z.json());
export const boardFilesSchema = z.record(z.string(), jsonObject);
export const boardSceneSchema = z.object({
  elements: z.array(jsonObject).max(2000), appState: jsonObject,
}).strict().refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= WORKBENCH_SCENE_BYTES, "whiteboard_scene_too_large");
export type BoardScene = z.infer<typeof boardSceneSchema>;

const revision = z.number().int().nonnegative();
export const workbenchHostCopyDeleteSchema = z.object({ expectedRevision: revision.min(1) }).strict();
const markdown = z.string().refine(value => new TextEncoder().encode(value).length <= WORKBENCH_MARKDOWN_BYTES, "markdown_too_large");
const content = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("markdown"), text: markdown }).strict(),
  z.object({ kind: z.literal("whiteboard"), scene: boardSceneSchema, files: boardFilesSchema }).strict(),
]);
export const workbenchHostCopyWriteSchema = z.object({
  expectedRevision: revision, title: z.string().trim().min(1).max(128), content,
}).strict();
export const workbenchHostCopySummarySchema = z.object({
  id: workbenchHostCopyId, title: z.string().min(1).max(128), kind: z.enum(["markdown", "whiteboard"]),
  revision: revision.min(1), updatedAt: z.number().int().nonnegative(),
}).strict();
export const workbenchHostCopySchema = workbenchHostCopySummarySchema.extend({ content }).refine(value => value.kind === value.content.kind);
export const workbenchHostCopyListSchema = z.array(workbenchHostCopySummarySchema).max(64);
export const workbenchHostCopyLinkSchema = z.object({ id: workbenchHostCopyId, revision, localRevision: revision, title: z.string().min(1).max(128) }).strict();
export type WorkbenchHostCopySummary = z.infer<typeof workbenchHostCopySummarySchema>;
export type WorkbenchHostCopyWrite = z.infer<typeof workbenchHostCopyWriteSchema>;
export type WorkbenchHostCopyLink = z.infer<typeof workbenchHostCopyLinkSchema>;

export function currentWhiteboardCopy(scene: BoardScene, files: z.infer<typeof boardFilesSchema>) {
  const elements = scene.elements.filter(element => element.isDeleted !== true);
  const fileIds = new Set(elements.filter(element => element.type === "image").map(element => element.fileId));
  return { kind: "whiteboard" as const, scene: { ...scene, elements }, files: Object.fromEntries(Object.entries(files).filter(([id]) => fileIds.has(id))) };
}

export const boardRasterMime = /^(image\/(?:png|jpeg|webp|gif))$/;
const validatedImages = new WeakSet<object>();
const editableTypes = new Set(["rectangle", "ellipse", "diamond", "text", "line", "arrow", "freedraw", "image", "frame"]);
export function validateBoardCopyScene(scene: BoardScene, files: z.infer<typeof boardFilesSchema>) {
  boardSceneSchema.parse(scene);
  const ids = new Set<string>();
  for (const element of scene.elements) {
    if (typeof element.id !== "string" || !element.id || ids.has(element.id) || !editableTypes.has(String(element.type))) throw new Error("whiteboard_unsupported_element");
    ids.add(element.id);
    if (element.link && (typeof element.link !== "string" || !/^(https?:|mailto:)/i.test(element.link))) throw new Error("whiteboard_unsafe_link");
    if (element.type === "image" && (typeof element.fileId !== "string" || !files[element.fileId])) throw new Error("whiteboard_image_missing");
  }
  const referenced = new Set(scene.elements.filter(element => element.type === "image").map(element => String(element.fileId)));
  for (const id of referenced) {
    const file = files[id];
    if (validatedImages.has(file)) continue;
    if (file.id !== id || typeof file.mimeType !== "string" || !boardRasterMime.test(file.mimeType) || typeof file.dataURL !== "string" || !file.dataURL.startsWith(`data:${file.mimeType};base64,`)) throw new Error("whiteboard_unsupported_image");
    const payload = file.dataURL.slice(file.dataURL.indexOf(",") + 1);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) throw new Error("whiteboard_invalid_image");
    const header = atob(payload.slice(0, 32));
    if (file.mimeType === "image/png" && !header.startsWith("\x89PNG\r\n\x1a\n") || file.mimeType === "image/jpeg" && !header.startsWith("\xff\xd8\xff") || file.mimeType === "image/gif" && !/^GIF8[79]a/.test(header) || file.mimeType === "image/webp" && !(header.startsWith("RIFF") && header.slice(8, 12) === "WEBP")) throw new Error("whiteboard_invalid_image");
    validatedImages.add(file);
  }
}
