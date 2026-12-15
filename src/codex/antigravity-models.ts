import { spawnEngine } from "../runtime/engine-process.js";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { resolvePlatformHome } from "./adapter-account-quota.js";
import { applyAntigravityChildEnv } from "./antigravity-acp-support.js";
import { antigravityPreset } from "../client-protocol/antigravity-presets.js";
import { EFFORT_LEVELS, type EffortLevel } from "../state/config-file-schema.js";

const run = promisify(execFile);
export type AntigravityModel = { id: string; label?: string; efforts: ("" | EffortLevel)[] };
export function antigravityPresetEffort(model: string | undefined): EffortLevel | undefined {
  return antigravityPreset(model)?.effort;
}
/** agy models advertises concrete provider variants, not the CLI flag's union. */
export function parseAntigravityModels(output: string): AntigravityModel[] {
  const labels = new Map<string, string>();
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const match = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._/-]{0,127})\t(\S[^\t]*)/);
    if (match && !labels.has(match[1]!)) labels.set(match[1]!, match[2]!.trim().slice(0, 160));
  }
  return [...labels].map(([id, label]) => {
    // A concrete preset already fixes the effort. agy rejects a different
    // --effort even when a sibling model supports it. Family-aware pickers
    // select another concrete ID from this catalog.
    const effort = antigravityPresetEffort(id);
    return { id, label, efforts: ["", ...(effort ? [effort] : [])] };
  });
}
/** Prefer Argon for new Bots only when this host/account actually advertises it. */
export function preferredAntigravityModel(models: readonly { id: string }[]): string {
  return models.find((model) => model.id === "gemini-4-argon-medium")?.id ?? "";
}
export function antigravityEffortChoices(models: AntigravityModel[], model: string): ("" | EffortLevel)[] {
  // An unspecified/default model can change independently of this App. Never
  // claim its capabilities from the first list row or from another provider.
  if (!model) return [""];
  const exact = models.find((item) => item.id === model);
  if (exact) return exact.efforts;
  const variants = models.filter((item) => item.id.replace(/-(low|medium|high|xhigh|max|ultra)$/, "") === model);
  return ["", ...EFFORT_LEVELS.filter(level => variants.some(item => item.efforts.includes(level)))];
}
/** `agy models` queries the Antigravity backend and can exceed 9–12 s on slower networks or cold starts. */
export const ANTIGRAVITY_MODELS_TIMEOUT_MS = 15_000;
const cache = new Map<string, { expires: number; settled: boolean; result: Promise<AntigravityModel[]> }>();
/** Bounded read-only discovery; never runs a model turn or exposes stderr.
 * `reread` skips a settled answer but still joins a read in progress. */
export function discoverAntigravityModels(
  env: NodeJS.ProcessEnv = process.env,
  reread = false,
  timeoutMs = ANTIGRAVITY_MODELS_TIMEOUT_MS,
  quotaScope?: { executable: string; credentialRevision: string; cwd: string },
): Promise<AntigravityModel[]> {
  const executable = (quotaScope?.executable ?? (env.ANTIGRAVITY_EXECUTABLE || "agy")).trim().replace(/^"(.*)"$/, "$1");
  const cwd = quotaScope?.cwd ?? os.tmpdir();
  // Key cached catalogs to native sign-in changes without opening credential files.
  const gemini = path.join(resolvePlatformHome(env), ".gemini");
  const accountRevision = ["antigravity-cli/antigravity-oauth-token", "google_accounts.json", "oauth_creds.json"].map(file => {
    try {
      const stat = statSync(path.join(gemini, file));
      return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
    } catch { return null; }
  });
  // Settings and adapter children share a catalog even if App-only variables
  // differ. Include selectors and transport variables used by the native CLI.
  const nativeEnv = Object.entries(env)
    .filter(([name]) => /^(?:AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_|GCLOUD_|CLOUDSDK_|XDG_|SSL_CERT_|LC_)|^(?:PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|COMSPEC|NODE_EXTRA_CA_CERTS|(?:HTTPS?|ALL|NO)_PROXY)$/i.test(name))
    .filter(([name]) => name !== "AGY_CLI_HIDE_ACCOUNT_INFO" && name !== "AGY_CLI_DISABLE_AUTO_UPDATE" && name !== "ANTIGRAVITY_EXECUTABLE")
    .sort(([left], [right]) => left.localeCompare(right));
  const key = createHash("sha256").update(JSON.stringify([executable, cwd, nativeEnv, accountRevision, quotaScope?.credentialRevision])).digest("hex");
  const current = cache.get(key); if (current && (reread ? !current.settled : current.expires > Date.now())) return current.result;
  const childEnv = applyAntigravityChildEnv(env);
  delete childEnv.CCTB_SEND_TOKEN;
  let command = executable, args = ["models"];
  if (/\.(cmd|bat)$/i.test(command)) { args = ["/d", "/s", "/c", command, ...args]; command = env.ComSpec || "cmd.exe"; }
  else if (/\.ps1$/i.test(command)) { args = ["-NoProfile", "-File", command, ...args]; command = "pwsh"; }
  const entry = { expires: Date.now() + 300_000, settled: false, result: Promise.resolve([] as AntigravityModel[]) };
  const result = process.platform === "win32" ? new Promise<{ stdout: string }>((resolve, reject) => {
    const child = spawnEngine(executable, ["models"], { env: childEnv, cwd, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    let output = "", length = 0;
    child.stdout?.on("data", (chunk: Buffer) => { length += chunk.length; if (length > 128 * 1024) { child.kill(); reject(new Error("model_output_limit")); } else output += chunk; });
    child.stderr?.resume(); child.once("error", reject); child.once("close", code => code === 0 ? resolve({ stdout: output }) : reject(new Error("model_list_failed")));
  }) : run(command, args, { env: childEnv, cwd, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 128 * 1024, windowsHide: true });
  entry.result = result
    .then(({ stdout }) => parseAntigravityModels(stdout), () => []).then((models) => { entry.settled = true; if (!models.length) entry.expires = Date.now() + 3000; return models; });
  if (cache.size >= 16 && !current) cache.delete(cache.keys().next().value!);
  cache.set(key, entry); return entry.result;
}
