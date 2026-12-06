import { win32 } from "node:path";
import { z } from "zod";
import type { ListeningEndpoint, LocalExecFn } from "./antigravity-local-server.js";

const wrappers = ["cmd.exe", "powershell.exe", "pwsh.exe"];
const engines = ["agy.exe", "antigravity-cli.exe", "antigravity_cli.exe"];
const MAX_PROCESSES = 32;
const MAX_LINEAGE = 5;
const MAX_LISTENERS = 64;
const pidSchema = z.number().int().positive().max(0xffffffff);
const processSchema = z.object({
  pid: pidSchema, parentPid: pidSchema, name: z.string().min(1), started: z.string().regex(/^[1-9]\d{0,18}$/),
});
const reportSchema = z.object({
  owners: z.array(z.object({ lineage: z.array(processSchema).min(1).max(MAX_LINEAGE) })).max(MAX_PROCESSES),
  current: z.array(processSchema).max(MAX_PROCESSES),
  listeners: z.array(z.object({ pid: pidSchema, address: z.string(), port: z.number().int().min(1).max(65535) })).max(MAX_LISTENERS),
});
type ProcessRow = z.infer<typeof processSchema>;

function inspectionCommand(rootPid: number): string {
  const wrapperList = wrappers.map(name => `'${name}'`).join(", ");
  // Filter at the operating system boundary. Never collect command lines or
  // open the complete process or socket table. Stop walking at the engine.
  const names = [...wrappers, ...engines].map(name => `Name = '${name}'`).join(" OR ");
  return `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$wrappers = @(${wrapperList})
$seen = [Collections.Generic.HashSet[uint32]]::new()
$owners = [Collections.Generic.List[object]]::new()
function Read-ProcessMetadata($filter) {
  Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId, ParentProcessId, Name, CreationDate
}
function Format-ProcessMetadata($process) {
  [pscustomobject]@{ pid = $process.ProcessId; parentPid = $process.ParentProcessId; name = $process.Name; started = [string]($process.CreationDate.ToFileTimeUtc()) }
}
function Find-Owner($process, $parents) {
  if (!$process.CreationDate -or $seen.Count -ge ${MAX_PROCESSES} -or !$seen.Add($process.ProcessId)) { return }
  $lineage = @($parents) + @(Format-ProcessMetadata $process)
  if ($wrappers -notcontains $process.Name) {
    $owners.Add([pscustomobject]@{ lineage = $lineage })
  } elseif ($lineage.Count -lt ${MAX_LINEAGE}) {
    foreach ($child in (Read-ProcessMetadata "ParentProcessId = $($process.ProcessId) AND (${names})")) {
      if ($seen.Count -ge ${MAX_PROCESSES}) { break }
      if ($child.CreationDate -gt $process.CreationDate) { Find-Owner $child $lineage }
    }
  }
}
$root = @(Read-ProcessMetadata 'ProcessId = ${rootPid} AND ParentProcessId = ${process.pid}')
if ($root.Count -ne 1) { return }
Find-Owner $root[0] @()
if (!$owners.Count) { return }
$pids = @($owners | ForEach-Object { $_.lineage[-1].pid })
$listeners = @(Get-NetTCPConnection -OwningProcess $pids -State Listen -LocalAddress @('127.0.0.1', '0.0.0.0', '::1', '::') -ErrorAction SilentlyContinue |
  Select-Object -First ${MAX_LISTENERS} | ForEach-Object { [pscustomobject]@{ pid = $_.OwningProcess; address = $_.LocalAddress; port = $_.LocalPort } })
if (!$listeners.Count) { return }
$filter = ($seen | ForEach-Object { "ProcessId = $_" }) -join " OR "
$current = @(Read-ProcessMetadata $filter | Where-Object { $_.CreationDate } | ForEach-Object { Format-ProcessMetadata $_ })
[pscustomobject]@{ owners = $owners.ToArray(); current = $current; listeners = $listeners } | ConvertTo-Json -Compress -Depth 6
`;
}

function verifiedOwner(lineage: ProcessRow[], current: Map<number, ProcessRow>, rootPid: number): number | undefined {
  const root = lineage[0]!, owner = lineage.at(-1)!;
  if (root.pid !== rootPid || root.parentPid !== process.pid || wrappers.includes(owner.name.toLowerCase())) return;
  if (lineage.length > 1 && !engines.includes(owner.name.toLowerCase())) return;
  for (const [index, row] of lineage.entries()) {
    const live = current.get(row.pid), parent = lineage[index - 1];
    if (!live || live.started !== row.started || live.parentPid !== row.parentPid || live.name !== row.name) return;
    if (parent && (row.parentPid !== parent.pid || !wrappers.includes(parent.name.toLowerCase())
      || BigInt(row.started) <= BigInt(parent.started))) return;
  }
  return owner.pid;
}

export async function listOwnedWindowsAgyListeners(rootPid: number, execFile: LocalExecFn, signal?: AbortSignal): Promise<ListeningEndpoint[]> {
  if (!pidSchema.safeParse(rootPid).success || signal?.aborted) return [];
  const file = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execFile(file, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", inspectionCommand(rootPid)], signal);
  if (!stdout.trim() || signal?.aborted) return [];
  const report = reportSchema.safeParse(JSON.parse(stdout));
  if (!report.success) return [];
  const { owners, current, listeners } = report.data;
  const live = new Map(current.map(row => [row.pid, row]));
  if (live.size !== current.length) return [];
  const eligible = new Set(owners.map(({ lineage }) => verifiedOwner(lineage, live, rootPid)));
  const endpoints = new Map<string, ListeningEndpoint>();
  for (const { pid, address, port } of listeners) {
    if (!eligible.has(pid)) continue;
    const host = address === "::1" || address === "::" ? "::1"
      : address === "127.0.0.1" || address === "0.0.0.0" ? "127.0.0.1" : undefined;
    if (host) endpoints.set(`${host}:${port}`, { host, port });
  }
  return [...endpoints.values()];
}
