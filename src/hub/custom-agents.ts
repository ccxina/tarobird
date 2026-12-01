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
} from "../runtime/custom-acp-agents.js";
import { HubError } from "./store.js";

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
    const stored = this.read();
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

  async save(rawInput: CustomAgentSaveInput): Promise<{ state: CustomAgentsState; probe: CustomAgentProbeResult }> {
    const input = customAgentSaveInputSchema.parse(rawInput);
    const env = this.envProvider();

    const existing = this.read();
    if (existing.receipt?.requestId === input.requestId) {
      const state = this.list(input.requestId);
      const saved = state.agents.find((a) => a.id === input.agent.id);
      const samePayload = saved
        && saved.name === input.agent.name
        && saved.executable === input.agent.executable
        && JSON.stringify(saved.args) === JSON.stringify(input.agent.args)
        && (saved.cwd ?? "") === (input.agent.cwd ?? "");
      if (samePayload && saved.capabilities) {
        return {
          state,
          probe: {
            ok: true,
            resolvedExecutable: saved.resolvedExecutable ?? saved.executable,
            elapsedMs: 0,
            capabilities: saved.capabilities,
          },
        };
      }
      throw new HubError("custom_agents_request_conflict", 409);
    }

    // Probe BEFORE taking write lock / mutating state so failed setups never leave dirty files.
    const probe = await probeCustomAcpAgent(
      {
        executable: input.agent.executable,
        args: input.agent.args,
        ...(input.agent.cwd ? { cwd: input.agent.cwd } : {}),
      },
      { env, fallbackCwd: this.directory },
    );
    if (!probe.ok) {
      throw new HubError(`custom_agent_probe_failed:${probe.code}`, 400);
    }

    const state = await withFileMutex(customAgentsFile(this.directory), async () => {
      const stored = this.read();
      const currentRevision = customAgentsRevision(stored.agents);
      if (stored.receipt?.requestId === input.requestId) {
        return this.list(input.requestId);
      }
      if (input.revision !== currentRevision) {
        throw new HubError("custom_agents_revision_conflict", 409);
      }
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
        receipt: { requestId: input.requestId, revision: nextRevision },
      });
      return this.list(input.requestId);
    });

    return { state, probe };
  }

  async remove(rawId: string, rawInput: CustomAgentDeleteInput): Promise<CustomAgentsState> {
    const id = customAgentIdSchema.parse(rawId);
    const input = customAgentDeleteInputSchema.parse(rawInput);
    return withFileMutex(customAgentsFile(this.directory), async () => {
      const stored = this.read();
      const currentRevision = customAgentsRevision(stored.agents);
      if (stored.receipt?.requestId === input.requestId) {
        return this.list(input.requestId);
      }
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
        receipt: { requestId: input.requestId, revision: nextRevision },
      });
      return this.list(input.requestId);
    });
  }
}
