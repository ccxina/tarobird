import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { npmShimEntrypoint, spawnEngine } from "../src/runtime/engine-process.js";

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture() {
  root = await mkdtemp(path.join(os.tmpdir(), "engine launcher "));
  const bin = path.join(root, "fixture bin");
  const cwd = path.join(root, "working directory");
  const entry = path.join(bin, "node_modules", "fixture-cli", "main.cjs");
  await mkdir(path.dirname(entry), { recursive: true });
  await mkdir(cwd);
  await writeFile(entry, [
    'let stdin = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", data => { stdin += data; });',
    'process.stdin.on("end", () => {',
    '  console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), stdin }));',
    '  console.error("fixture stderr");',
    '});',
  ].join("\n"));
  return { bin, cwd, entry };
}

async function assertLaunch(command: string, args: string[], cwd: string, env = process.env) {
  const child = spawnEngine(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.setEncoding("utf8").on("data", data => { stdout += data; });
  child.stderr!.setEncoding("utf8").on("data", data => { stderr += data; });
  child.stdin!.end("stdin from host\n");
  await expect(once(child, "close")).resolves.toEqual([0, null]);
  const result = JSON.parse(stdout);
  expect(await realpath(result.cwd)).toBe(await realpath(cwd));
  expect(result).toMatchObject({ args: ["ordinary argument", "another value"], stdin: "stdin from host\n" });
  expect(stderr.trim()).toBe("fixture stderr");
}

it("resolves the patched package from the engine launcher", () => {
  const requireFromEngine = createRequire(new URL("../src/runtime/engine-process.ts", import.meta.url));
  expect(requireFromEngine("cross-spawn/package.json").version).toBe("7.1.2");
});

it("preserves cwd, argument boundaries and piped stdio for a native executable", async () => {
  const { entry, cwd } = await fixture();
  await assertLaunch(process.execPath, [entry, "ordinary argument", "another value"], cwd);
});

it.skipIf(process.platform !== "win32")("runs a custom cmd from a spaced path with the exact cwd and piped stdio", async () => {
  const { bin, entry, cwd } = await fixture();
  const launcher = path.join(bin, "custom launcher.cmd");
  await writeFile(launcher, '@echo off\r\n"%FIXTURE_NODE%" "%FIXTURE_ENTRY%" %*\r\n');
  expect(npmShimEntrypoint(launcher)).toBeUndefined();
  await assertLaunch(launcher, ["ordinary argument", "another value"], cwd, {
    ...process.env, FIXTURE_NODE: process.execPath, FIXTURE_ENTRY: entry,
  });
});

it.skipIf(process.platform !== "win32")("runs an npm shim found via PATH with the exact cwd and piped stdio", async () => {
  const { bin, entry, cwd } = await fixture();
  const launcher = path.join(bin, "fixture-npm.cmd");
  await writeFile(launcher, '@ECHO OFF\r\n"%_prog%" "%dp0%\\node_modules\\fixture-cli\\main.cjs" %*\r\n');
  expect(npmShimEntrypoint(launcher)).toBe(entry);
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === "path") ?? "Path";
  await assertLaunch("fixture-npm", ["ordinary argument", "another value"], cwd, {
    ...process.env, [pathKey]: [bin, process.env[pathKey]].filter(Boolean).join(path.delimiter),
  });
});
