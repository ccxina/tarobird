import { createHash } from "node:crypto";
import {
  customAgentDeleteInputSchema,
  customAgentIdSchema,
  customAgentProbeInputSchema,
  customAgentSaveInputSchema,
  type CustomAgentDeleteInput,
  type CustomAgentEntry,
  type CustomAgentProbeInput,
  type CustomAgentProbeResult,
  type CustomAgentSaveInput,
  type CustomAgentsState,
} from "../client-protocol/custom-agents.js";
import { withFileMutex } from "../state/file-mutex.js";
import { resolveEngineExecutable } from "../runtime/engine-process.js";
import {
  CustomAgentsReadError,
  customAgentsFile,
  customAgentsRevision,
  probeCustomAcpAgent,
  readCustomAgentsFile,
  writeCustomAgentsFileAtomic,
  type StoredCustomAgent,
  type StoredCustomAgentsFile,
} from "../runtime/custom-acp-agents.js";
import { HubError } from "./store.js";

function fingerprintCustomAgentSave(input: CustomAgentSaveInput, op: "save" | "create"): string {
  return createHash("sha256")
    .update(JSON.stringify({
      op,
      id: input.agent.id,
      name: input.agent.name,
      executable: input.agent.executable,
      args: input.agent.args,
      cwd: input.agent.cwd ?? "",
    }))
    .digest("hex");
}

function fingerprintCustomAgentRemove(id: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ op: "remove", id }))
    .digest("hex");
}

function sameLegacySavePayload(saved: CustomAgentEntry | undefined, input: CustomAgentSaveInput): boolean {
  return Boolean(
    saved
    && saved.name === input.agent.name
    && saved.executable === input.agent.executable
    && JSON.stringify(saved.args) === JSON.stringify(input.agent.args)
    && (saved.cwd ?? "") === (input.agent.cwd ?? ""),
  );
}

function verifyReplayReceipt(
  stored: StoredCustomAgentsFile,
  requestId: string,
  expectedFingerprint: string,
  legacyMatch?: () => boolean,
): boolean {
  if (stored.receipt?.requestId !== requestId) return false;
  if (stored.receipt.fingerprint) {
    if (stored.receipt.fingerprint === expectedFingerprint) return true;
    throw new HubError("custom_agents_request_conflict", 409);
  }
  if (legacyMatch && legacyMatch()) return true;
  throw new HubError("custom_agents_request_conflict", 409);
}

export class HubCustomAgents {
  constructor(
    readonly directory: string,
    readonly envProvider: () => NodeJS.ProcessEnv,
  ) {}

  private read() {
    try {
      return readCustomAgentsFile(this.directory);
    } catch (error) {
      if (error instanceof CustomAgentsReadError) throw new HubError(error.message, 503);
      throw error;
    }
  }

  private toEntry(agent: StoredCustomAgent, env: NodeJS.ProcessEnv): CustomAgentEntry {
    const resolvedExecutable = resolveEngineExecutable(agent.executable, env) ?? null;
    return {
      id: agent.id,
      name: agent.name,
      protocol: agent.protocol,
      executable: agent.executable,
      args: [...agent.args],
      ...(agent.cwd ? { cwd: agent.cwd } : {}),
      available: Boolean(resolvedExecutable),
      resolvedExecutable,
      verifiedAt: agent.verifiedAt,
      capabilities: agent.capabilities,
    };
  }

  list(requestId?: string): CustomAgentsState {
    return this.view(this.read(), requestId);
  }

  private view(stored: StoredCustomAgentsFile, requestId?: string): CustomAgentsState {
    const env = this.envProvider();
    const revision = customAgentsRevision(stored.agents);
    const receipt = requestId && stored.receipt?.requestId === requestId ? stored.receipt : null;
    return {
      revision,
      receipt,
      agents: stored.agents
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .map((agent) => this.toEntry(agent, env)),
    };
  }

  find(agentId: string): CustomAgentEntry | undefined {
    const parsedId = customAgentIdSchema.safeParse(agentId);
    if (!parsedId.success) return undefined;
    const stored = this.read();
    const found = stored.agents.find((agent) => agent.id === parsedId.data);
    if (!found) return undefined;
    return this.toEntry(found, this.envProvider());
  }

  async test(rawInput: CustomAgentProbeInput): Promise<CustomAgentProbeResult> {
    const input = customAgentProbeInputSchema.parse(rawInput);
    return probeCustomAcpAgent(input, { env: this.envProvider(), fallbackCwd: this.directory });
  }

  async save(rawInput: CustomAgentSaveInput, operation: "save" | "create" = "save"): Promise<{ state: CustomAgentsState; probe: CustomAgentProbeResult }> {
    const input = customAgentSaveInputSchema.parse(rawInput);
    const env = this.envProvider();
    const fingerprint = fingerprintCustomAgentSave(input, operation);

    const buildReplayResponse = (stored: StoredCustomAgentsFile): { state: CustomAgentsState; probe: CustomAgentProbeResult } | null => {
      if (stored.receipt?.requestId !== input.requestId) return null;
      const state = this.view(stored, input.requestId);
      const saved = state.agents.find((a) => a.id === input.agent.id);
      verifyReplayReceipt(stored, input.requestId, fingerprint, operation === "save" ? () => sameLegacySavePayload(saved, input) : undefined);
      if (!saved || !saved.capabilities) {
        throw new HubError("custom_agents_request_conflict", 409);
      }
      return {
        state,
        probe: {
          ok: true,
          resolvedExecutable: saved.resolvedExecutable ?? saved.executable,
          elapsedMs: 0,
          capabilities: saved.capabilities,
        },
      };
    };

    const existing = this.read();
    const fastReplay = buildReplayResponse(existing);
    if (fastReplay) return fastReplay;

    const probeAgent = async () => {
      const result = await probeCustomAcpAgent(
        {
          executable: input.agent.executable,
          args: input.agent.args,
          ...(input.agent.cwd ? { cwd: input.agent.cwd } : {}),
        },
        { env, fallbackCwd: this.directory },
      );
      if (!result.ok) throw new HubError(`custom_agent_probe_failed:${result.code}`, 400);
      return result;
    };
    const saveProbe = operation === "save" ? await probeAgent() : undefined;

    return withFileMutex(customAgentsFile(this.directory), async () => {
      const stored = this.read();
      const lockedReplay = buildReplayResponse(stored);
      if (lockedReplay) return lockedReplay;

      if (operation === "create" && stored.agents.some(agent => agent.id === input.agent.id)) {
        throw new HubError("custom_agent_id_exists", 409);
      }
      const currentRevision = customAgentsRevision(stored.agents);
      if (input.revision !== currentRevision) {
        throw new HubError("custom_agents_revision_conflict", 409);
      }
      // Keep create's check and probe in the same lock. A competing duplicate
      // can neither launch its command nor replace the first registration.
      const probe = saveProbe ?? await probeAgent();
      const nextEntry: StoredCustomAgent = {
        id: input.agent.id,
        name: input.agent.name,
        protocol: "acp-stdio",
        executable: input.agent.executable,
        args: [...input.agent.args],
        ...(input.agent.cwd ? { cwd: input.agent.cwd } : {}),
        verifiedAt: Date.now(),
        capabilities: probe.capabilities,
      };
      const others = stored.agents.filter((a) => a.id !== nextEntry.id);
      const nextAgents = [...others, nextEntry];
      if (nextAgents.length > 64) {
        throw new HubError("custom_agents_limit_exceeded", 400);
      }
      const nextRevision = customAgentsRevision(nextAgents);
      await writeCustomAgentsFileAtomic(this.directory, {
        version: 1,
        agents: nextAgents,
        receipt: { requestId: input.requestId, revision: nextRevision, fingerprint },
      });
      return { state: this.list(input.requestId), probe };
    });
  }

  async remove(rawId: string, rawInput: CustomAgentDeleteInput): Promise<CustomAgentsState> {
    const id = customAgentIdSchema.parse(rawId);
    const input = customAgentDeleteInputSchema.parse(rawInput);
    const fingerprint = fingerprintCustomAgentRemove(id);
    return withFileMutex(customAgentsFile(this.directory), async () => {
      const stored = this.read();
      if (verifyReplayReceipt(stored, input.requestId, fingerprint)) {
        return this.list(input.requestId);
      }
      const currentRevision = customAgentsRevision(stored.agents);
      if (input.revision !== currentRevision) {
        throw new HubError("custom_agents_revision_conflict", 409);
      }
      const nextAgents = stored.agents.filter((a) => a.id !== id);
      if (nextAgents.length === stored.agents.length) {
        throw new HubError("custom_agent_not_found", 404);
      }
      const nextRevision = customAgentsRevision(nextAgents);
      await writeCustomAgentsFileAtomic(this.directory, {
        version: 1,
        agents: nextAgents,
        receipt: { requestId: input.requestId, revision: nextRevision, fingerprint },
      });
      return this.list(input.requestId);
    });
  }
}
