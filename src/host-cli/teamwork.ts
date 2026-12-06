import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { z } from "zod";
import { idSchema } from "../client-protocol/index.js";
import {
  teamworkCreateSchema,
  teamworkDeleteSchema,
  teamworkDetailSchema,
  teamworkRunSchema,
  teamworkStartRunSchema,
  teamworkStopRunSchema,
  teamworkUpdateSchema,
  teamworkWorkflowConfigSchema,
  teamworkWorkflowSchema,
} from "../client-protocol/teamwork.js";
import type { LocalHostClient } from "./client.js";

export interface TeamworkCommandOptions {
  from?: string;
  revision?: string;
  "text-file"?: string;
  "request-id"?: string;
  run?: string;
  attempt?: string;
  yes?: boolean;
}

/** One-shot headless CLI operations for Team work workflows against the local Hub. */
export async function runTeamworkCommand(
  client: Pick<LocalHostClient, "request">,
  command: string | undefined,
  workflowId: string | undefined,
  options: TeamworkCommandOptions,
  receipt: (requestId: string) => void = () => {},
) {
  const allowed: Record<string, string[]> = {
    list: [],
    show: [],
    create: ["from", "request-id"],
    update: ["from", "revision"],
    delete: ["revision", "yes"],
    run: ["text-file", "revision", "request-id"],
    stop: ["run", "request-id", "attempt"],
  };
  if (!command || !Object.hasOwn(allowed, command)) {
    throw new Error("用法：tarobot teamwork list|show|create|update|run|stop|delete；请执行 tarobot --help。");
  }
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && !allowed[command]!.includes(key)) {
      throw new Error(`teamwork ${command} 不支持 --${key}。`);
    }
  }
  if (["list", "create"].includes(command) && workflowId !== undefined) {
    throw new Error(`teamwork ${command} 不接受工作流 ID。`);
  }

  const route =
    command === "list" || command === "create"
      ? "/api/teamworks"
      : `/api/teamworks/${idSchema.parse(required(workflowId, "缺少 Team work 工作流 ID；请先 teamwork list。"))}`;

  if (command === "list") {
    return z.object({ items: z.array(teamworkWorkflowSchema) }).parse(await client.request(route));
  }
  if (command === "show") {
    return teamworkDetailSchema.parse(await client.request(route));
  }
  if (command === "delete") {
    if (options.yes !== true) {
      throw new Error("删除 Team work 工作流会保留关联对话；核对工作流 ID 和 --revision 后加 --yes 执行。");
    }
    const input = teamworkDeleteSchema.parse({ revision: required(options.revision, "缺少 --revision。") });
    return z.object({ ok: z.literal(true) }).parse(await client.request(route, "DELETE", input));
  }
  if (command === "update") {
    const revision = idSchema.parse(required(options.revision, "缺少 --revision。"));
    const config = teamworkWorkflowConfigSchema.parse(
      JSON.parse(await readInput(required(options.from, "缺少 --from 配置文件。"), 512 * 1024)),
    );
    const input = teamworkUpdateSchema.parse({ revision, config });
    return teamworkWorkflowSchema.parse(await client.request(route, "PUT", input));
  }

  const requestId = idSchema.parse(options["request-id"] ?? randomUUID());
  if (command === "create") {
    const config = teamworkWorkflowConfigSchema.parse(
      JSON.parse(await readInput(required(options.from, "缺少 --from 配置文件。"), 512 * 1024)),
    );
    const input = teamworkCreateSchema.parse({ requestId, config });
    receipt(requestId);
    return teamworkWorkflowSchema.parse(await client.request(route, "POST", input));
  }
  if (command === "stop") {
    const runId = idSchema.parse(required(options.run, "缺少 --run 运行 ID；请先 teamwork show ID。"));
    const input = teamworkStopRunSchema.parse({ requestId, attempt: options.attempt, cancellationReceipt: true });
    receipt(requestId);
    return teamworkRunSchema.parse(await client.request(`${route}/runs/${runId}/stop`, "POST", input));
  }

  const goal = options["text-file"] !== undefined
    ? await readInput(options["text-file"], 48_000 * 4)
    : "";
  const input = teamworkStartRunSchema.parse({
    requestId,
    goal,
    revision: options.revision,
  });
  receipt(requestId);
  return teamworkRunSchema.parse(await client.request(`${route}/runs/start`, "POST", input));
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new Error(message);
  return value;
}

async function readInput(file: string, maximum: number): Promise<string> {
  if (!file.trim() || file.includes("\0")) throw new Error("输入文件路径无效。");
  const checked = await lstat(file);
  if (!checked.isFile() || checked.size === 0 || checked.size > maximum) {
    throw new Error("输入须为大小受限、非空的普通文件，不能使用符号链接或设备文件。");
  }
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const bytes = Buffer.alloc(checked.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length === 0 || length > maximum) throw new Error("输入文件内容为空或超出大小限制。");
    return bytes.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}
