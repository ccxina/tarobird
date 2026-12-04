import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({
  deleteBusy: false, markerRemoved: false, removalError: undefined as Error | undefined,
  writeErrors: new Map<string, Error>(), failedWrites: [] as string[],
}));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rm: async (target: Parameters<typeof fs.rm>[0], options: Parameters<typeof fs.rm>[1]) => {
    if (path.basename(String(target)).startsWith("ticket-v1.")) {
      if (fault.removalError) throw fault.removalError;
      if (fault.deleteBusy) {
        await fs.rm(path.join(String(target), "released"), { force: true });
        fault.markerRemoved = true;
        throw Object.assign(new Error("simulated NTFS deletion pending"), { code: "EPERM" });
      }
    }
    return fs.rm(target, options);
  }, writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
    const filename = path.basename(String(args[0]));
    const error = fault.writeErrors.get(filename);
    if (error && path.basename(path.dirname(String(args[0]))).startsWith("ticket-v1.")) {
      fault.failedWrites.push(filename);
      throw error;
    }
    return fs.writeFile(...args);
  } };
});
import { withFileMutex } from "../src/state/file-mutex.js";
afterEach(() => {
  fault.deleteBusy = false;
  fault.markerRemoved = false;
  fault.removalError = undefined;
  fault.writeErrors.clear();
  fault.failedWrites.length = 0;
});

function diskFull(phase: string) {
  return Object.assign(new Error(phase + ": no space left on device"), { code: "ENOSPC" });
}

it.each([false, true])("preserves the allocation error and recovers on the next acquire when ticket deletion also fails: %s", async deletionFails => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "file-mutex-disk-full-")), target = path.join(dir, "state.json");
  const original = diskFull("publish number"), task = vi.fn(async () => "entered");
  try {
    fault.writeErrors.set("number.tmp", original);
    fault.writeErrors.set("released", diskFull("release marker"));
    if (deletionFails) fault.removalError = diskFull("remove ticket");

    await expect(withFileMutex(target, task)).rejects.toBe(original);
    expect(fault.failedWrites).toEqual(["number.tmp", "released"]);
    expect(task).not.toHaveBeenCalled();

    fault.writeErrors.clear();
    fault.removalError = undefined;
    await expect(withFileMutex(target, task, { waitTimeoutMs: 500 })).resolves.toBe("entered");
    expect(task).toHaveBeenCalledTimes(1);
    await expect(readdir(target + ".mutex.lock")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("keeps a completed task successful when marker creation fails but ticket deletion succeeds", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "file-mutex-release-full-")), target = path.join(dir, "state.json");
  try {
    fault.writeErrors.set("released", diskFull("release marker"));
    await expect(withFileMutex(target, async () => "committed")).resolves.toBe("committed");
    expect(fault.failedWrites).toEqual(["released"]);
    await expect(readdir(target + ".mutex.lock")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("preserves a task error when its release fails and retries only the abandoned ticket", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "file-mutex-task-error-")), target = path.join(dir, "state.json");
  const original = new Error("task failed");
  try {
    await expect(withFileMutex(target, async () => {
      fault.writeErrors.set("released", diskFull("release marker"));
      fault.removalError = diskFull("remove ticket");
      throw original;
    })).rejects.toBe(original);
    fault.writeErrors.clear();
    fault.removalError = undefined;
    await expect(withFileMutex(target, async () => "next", { waitTimeoutMs: 500 })).resolves.toBe("next");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("restores the released marker after EPERM partial cleanup, so a live process never strands a choosing ticket", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "file-mutex-release-")), target = path.join(dir, "state.json");
  try {
    fault.deleteBusy = true;
    await withFileMutex(target, async () => {});
    expect(fault.markerRemoved).toBe(true);
    const [name] = await readdir(`${target}.mutex.lock`);
    expect(name).toMatch(/^ticket-v1\./);
    expect(await readFile(path.join(`${target}.mutex.lock`, name!, "released"), "utf8")).toBe("");
    fault.deleteBusy = false;
    await withFileMutex(target, async () => {});
    await expect(readdir(`${target}.mutex.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { fault.deleteBusy = false; await rm(dir, { recursive: true, force: true }); }
});

it("separates the new ticket container from a legacy recoverer's directory removal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "file-mutex-release-")), target = path.join(dir, "state.json");
  try {
    await mkdir(`${target}.lock`);
    await withFileMutex(target, async () => {
      const [name] = await readdir(`${target}.mutex.lock`);
      await rm(`${target}.lock`, { recursive: true });
      await mkdir(`${target}.lock`);
      await writeFile(path.join(`${target}.lock`, "legacy-trash"), "");
      expect(await readFile(path.join(`${target}.mutex.lock`, name!, "number"), "utf8")).toBe("1");
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
