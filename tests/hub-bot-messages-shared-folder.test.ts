import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { HubServer } from "../src/hub/server.js";
import { BotMessages } from "../src/hub/bot-messages.js";
import { BOT_COMMS_SHARED_FOLDER_NAME, botCommsSharedFolderKey } from "../src/hub/conversation-folders.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { nodeFrameReader } from "../src/client-protocol/fragments-node.js";
import { CONVERSATION_SYNC_CAPABILITY } from "../src/client-protocol/snapshot.js";
import { networkId } from "../src/hub/private-network.js";
import { networkManifestSchema } from "../src/client-protocol/private-network.js";
import type { BotLocalRequest } from "../src/client-protocol/bot-messages.js";
import { bootstrapTrusted } from "./helpers/pairing-invite.js";

const guard = async () => undefined;

async function wirePrivateNetwork(hubs: Array<{ hub: HubServer; name: string }>) {
  const authority = hubs[0]!.hub;
  const nonce = randomBytes(32).toString("base64url");
  const manifest = networkManifestSchema.parse({
    v: 2,
    id: networkId(authority.auth.publicKey, nonce),
    name: "Demo Network",
    authorityKey: authority.auth.publicKey,
    genesisNonce: nonce,
    revision: 1,
    hosts: hubs.map(({ hub, name }) => ({
      publicKey: hub.auth.publicKey,
      name,
      routes: [],
      protocol: 2,
      state: "active",
      revoked: false,
    })),
    devices: [],
    revokedMembers: [],
    blockedBindings: [],
  });
  const membership = { manifest, signature: authority.auth.signNetworkManifest(manifest) };
  for (const { hub } of hubs) {
    await hub.store.db.run(
      "INSERT OR REPLACE INTO meta(key,value) VALUES('private-network:v1',?)",
      [JSON.stringify({
        v: 1,
        routes: [],
        membership,
        imported: {},
        revokedMembers: [],
        revokedHosts: [],
        retiredNetworks: [],
        admissions: [],
        peers: [],
        proofs: [],
        intents: {},
        lastSyncedAt: Date.now(),
        waiting: false,
      })],
    );
  }
}

async function seedBots(hub: HubServer, bots: Array<[string, string]>) {
  for (const [id, name] of bots) {
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')",
      [id, name, hashSecret(`secret-${id}-`.repeat(4))],
    );
  }
}

describe("host-local shared folder for new Bot communication conversations (#335)", () => {
  let root: string;
  let hostA: HubServer;
  let hostB: HubServer;
  let hostC: HubServer;
  let stateDirB: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "bot-comms-folder-"));
    stateDirB = path.join(root, "b");
    hostA = await HubServer.start({ stateDir: path.join(root, "a") });
    hostB = await HubServer.start({ stateDir: stateDirB });
    hostC = await HubServer.start({ stateDir: path.join(root, "c") });
    await hostA.profile.update({ name: "示例主机甲", revision: 0 });
    await hostB.profile.update({ name: "示例主机乙", revision: 0 });
    await hostC.profile.update({ name: "示例主机丙", revision: 0 });
    await seedBots(hostA, [["alpha", "Alpha"], ["alpha2", "Alpha Two"]]);
    await seedBots(hostB, [["beta", "Beta"], ["beta2", "Beta Two"]]);
    await seedBots(hostC, [["gamma", "Gamma"]]);
    await wirePrivateNetwork([
      { hub: hostA, name: "示例主机甲" },
      { hub: hostB, name: "示例主机乙" },
      { hub: hostC, name: "示例主机丙" },
    ]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await hostA?.close().catch(() => undefined);
    await hostB?.close().catch(() => undefined);
    await hostC?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  function connectExchange(from: HubServer, targets: HubServer[]) {
    const byKey = new Map(targets.map((h) => [h.auth.publicKey, h]));
    return new BotMessages(
      from.store,
      from.auth,
      from.network,
      from.attachments,
      async (peer, signed, body) => {
        const remote = byKey.get(peer.publicKey);
        if (!remote) throw new Error(`unexpected peer ${peer.name}`);
        return remote.botMessages.receive(signed, signed.passport.method, signed.passport.path, body);
      },
      undefined,
      undefined,
      undefined,
      from.conversationFolders,
    );
  }

  function req(
    host: string,
    bot: string,
    operation: BotLocalRequest["operation"],
    data: Record<string, unknown> = {},
    conversation?: string,
    requestId = randomUUID(),
  ): BotLocalRequest {
    return { operation, host, bot, requestId, data, ...(conversation ? { conversation } : {}) };
  }

  it("places all newly created single-host Bot communication conversations into one shared folder across Bots and threads", async () => {
    await hostA.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha", targetBot: "alpha2" }, guard);
    await hostA.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha2", targetBot: "alpha" }, guard);

    const conv1: any = await hostA.botMessages.local(req("示例主机甲", "alpha2", "resolve"), "alpha", guard, true);
    const folders1 = await hostA.conversationFolders.read("owner");
    expect(folders1.folders).toHaveLength(1);
    expect(folders1.folders[0]!.name).toBe(BOT_COMMS_SHARED_FOLDER_NAME);
    const sharedId = folders1.folders[0]!.id;
    expect(folders1.assignments).toEqual([{ conversationId: conv1.conversationId, folderId: sharedId }]);

    // Different Bot pair + explicit --new-conversation thread on the SAME host reuse the SAME single shared folder.
    const conv2: any = await hostA.botMessages.local(req("示例主机甲", "alpha", "resolve"), "alpha2", guard, true);
    const conv3: any = await hostA.botMessages.local(
      req("示例主机甲", "alpha2", "resolve", { newConversation: "Sprint Review" }),
      "alpha",
      guard,
      true,
    );
    const folders2 = await hostA.conversationFolders.read("owner");
    expect(folders2.folders).toHaveLength(1);
    expect(folders2.folders[0]!.id).toBe(sharedId);
    expect(folders2.assignments).toEqual(
      expect.arrayContaining([
        { conversationId: conv1.conversationId, folderId: sharedId },
        { conversationId: conv2.conversationId, folderId: sharedId },
        { conversationId: conv3.conversationId, folderId: sharedId },
      ]),
    );
    expect(folders2.assignments).toHaveLength(3);
  });

  it("creates only one shared folder under concurrent creations and retries/reconnects without bumping revision on reuse", async () => {
    await hostA.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha", targetBot: "alpha2" }, guard);
    await hostA.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha2", targetBot: "alpha" }, guard);

    const [c1, c2, c3]: any[] = await Promise.all([
      hostA.botMessages.local(req("示例主机甲", "alpha2", "resolve", { newConversation: "Thread 1" }), "alpha", guard, true),
      hostA.botMessages.local(req("示例主机甲", "alpha2", "resolve", { newConversation: "Thread 2" }), "alpha", guard, true),
      hostA.botMessages.local(req("示例主机甲", "alpha", "resolve"), "alpha2", guard, true),
    ]);
    const afterConcurrent = await hostA.conversationFolders.read("owner");
    expect(afterConcurrent.folders).toHaveLength(1);
    const sharedId = afterConcurrent.folders[0]!.id;
    expect(afterConcurrent.assignments).toHaveLength(3);
    expect(afterConcurrent.assignments.every((a) => a.folderId === sharedId)).toBe(true);

    // Retrying / re-resolving existing conversations does not create duplicate folders or mutate revision.
    const revBeforeRetry = afterConcurrent.revision;
    const retry1: any = await hostA.botMessages.local(req("示例主机甲", "alpha", "resolve"), "alpha2", guard, true);
    expect(retry1.conversationId).toBe(c3.conversationId);
    await hostA.botMessages.local(req("示例主机甲", "alpha2", "send", { text: "Follow-up", attachments: [] }, c1.conversationId), "alpha", guard, true);
    await hostA.botMessages.local(req("示例主机甲", "alpha2", "send", { text: "Follow-up 2", attachments: [] }, c2.conversationId), "alpha", guard, true);

    const afterRetries = await hostA.conversationFolders.read("owner");
    expect(afterRetries.revision).toBe(revBeforeRetry);
    expect(afterRetries.folders).toHaveLength(1);
  });

  it("scopes shared folders independently per host in cross-host communication without sharing or copying remote folder IDs", async () => {
    const fromA = connectExchange(hostA, [hostB, hostC]);
    const fromB = connectExchange(hostB, [hostA, hostC]);
    const fromC = connectExchange(hostC, [hostA, hostB]);
    await hostB.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha", targetBot: "beta" }, guard);
    await hostB.botMessages.grant({ sourceHost: "示例主机丙", sourceBot: "gamma", targetBot: "beta2" }, guard);
    await hostA.botMessages.grant({ sourceHost: "示例主机乙", sourceBot: "beta", targetBot: "alpha" }, guard);

    // Host A -> Host B creates local conversation + shared folder ONLY on Host B.
    const convB1: any = await fromA.local(req("示例主机乙", "beta", "resolve"), "alpha", guard, true);
    expect((await hostA.conversationFolders.read("owner")).folders).toHaveLength(0);
    const foldersB1 = await hostB.conversationFolders.read("owner");
    expect(foldersB1.folders).toHaveLength(1);
    const folderIdB = foldersB1.folders[0]!.id;
    expect(foldersB1.assignments).toEqual([{ conversationId: convB1.conversationId, folderId: folderIdB }]);

    // Another remote host (Host C) -> different Bot on Host B reuses Host B's SAME single shared folder.
    const convB2: any = await fromC.local(req("示例主机乙", "beta2", "resolve"), "gamma", guard, true);
    const foldersB2 = await hostB.conversationFolders.read("owner");
    expect(foldersB2.folders).toHaveLength(1);
    expect(foldersB2.folders[0]!.id).toBe(folderIdB);
    expect(foldersB2.assignments).toHaveLength(2);
    expect(foldersB2.assignments.find((a) => a.conversationId === convB2.conversationId)?.folderId).toBe(folderIdB);

    // Reverse direction (Host B -> Host A) creates Host A's OWN distinct host-local folder ID.
    const convA1: any = await fromB.local(req("示例主机甲", "alpha", "resolve"), "beta", guard, true);
    const foldersA = await hostA.conversationFolders.read("owner");
    expect(foldersA.folders).toHaveLength(1);
    const folderIdA = foldersA.folders[0]!.id;
    expect(folderIdA).not.toBe(folderIdB);
    expect(foldersA.assignments).toEqual([{ conversationId: convA1.conversationId, folderId: folderIdA }]);

    // Neither host modified the other host's folder assignments or imported remote folder IDs.
    const foldersBFinal = await hostB.conversationFolders.read("owner");
    expect(foldersBFinal.folders.map((f) => f.id)).toEqual([folderIdB]);
    expect(foldersBFinal.assignments.some((a) => a.conversationId === convA1.conversationId)).toBe(false);
    expect(foldersA.assignments.some((a) => a.conversationId === convB1.conversationId)).toBe(false);
  });

  it("never moves existing conversations, preserves manual custom folder and Unfiled assignments across cross-host activity and Hub restart", async () => {
    const fromA = connectExchange(hostA, [hostB]);
    await hostB.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha", targetBot: "beta" }, guard);
    await hostB.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha2", targetBot: "beta" }, guard);

    // Pre-existing user conversation intentionally left in Unfiled.
    const preExistingUnfiled = await hostB.store.createConversation("owner", ["beta"], "Existing Unfiled", "existing-unfiled");

    // New Bot communication chats land in Host B's shared folder.
    const commMovedCustom: any = await fromA.local(req("示例主机乙", "beta", "resolve"), "alpha", guard, true);
    const commMovedUnfiled: any = await fromA.local(req("示例主机乙", "beta", "resolve"), "alpha2", guard, true);
    const initialFolders = await hostB.conversationFolders.read("owner");
    const sharedId = initialFolders.folders[0]!.id;
    expect(initialFolders.assignments.find((a) => a.conversationId === preExistingUnfiled.id)).toBeUndefined();

    // User creates a custom folder, moves commMovedCustom into it, and moves commMovedUnfiled back to Unfiled.
    const withCustom = await hostB.conversationFolders.change("owner", {
      type: "create",
      id: "custom-project",
      name: "项目跟进",
      conversationId: commMovedCustom.conversationId,
      revision: initialFolders.revision,
    });
    const afterManualUnfiled = await hostB.conversationFolders.change("owner", {
      type: "move",
      conversationId: commMovedUnfiled.conversationId,
      folderId: null,
      revision: withCustom.revision,
    });
    const revisionAfterManualMoves = afterManualUnfiled.revision;

    // Cross-host activity (re-resolve + send) hits all three existing conversations.
    await fromA.local(req("示例主机乙", "beta", "resolve"), "alpha", guard, true);
    await fromA.local(req("示例主机乙", "beta", "send", { text: "Update custom", attachments: [] }, commMovedCustom.conversationId), "alpha", guard, true);
    await fromA.local(req("示例主机乙", "beta", "resolve"), "alpha2", guard, true);
    await fromA.local(req("示例主机乙", "beta", "send", { text: "Update unfiled", attachments: [] }, commMovedUnfiled.conversationId), "alpha2", guard, true);
    await fromA.local(req("示例主机乙", "beta", "send", { text: "Ping pre-existing", attachments: [] }, preExistingUnfiled.id), "alpha", guard, true);

    const afterActivity = await hostB.conversationFolders.read("owner");
    expect(afterActivity.revision).toBe(revisionAfterManualMoves);
    expect(afterActivity.assignments.find((a) => a.conversationId === commMovedCustom.conversationId)?.folderId).toBe("custom-project");
    expect(afterActivity.assignments.find((a) => a.conversationId === commMovedUnfiled.conversationId)).toBeUndefined();
    expect(afterActivity.assignments.find((a) => a.conversationId === preExistingUnfiled.id)).toBeUndefined();
    expect(afterActivity.folders.some((f) => f.id === sharedId)).toBe(true);

    // Restart Host B from the same SQLite directory and confirm persistence & non-migration.
    await hostB.close();
    hostB = await HubServer.start({ stateDir: stateDirB });
    const afterRestart = await hostB.conversationFolders.read("owner");
    expect(afterRestart.assignments.find((a) => a.conversationId === commMovedCustom.conversationId)?.folderId).toBe("custom-project");
    expect(afterRestart.assignments.find((a) => a.conversationId === commMovedUnfiled.conversationId)).toBeUndefined();
    expect(afterRestart.assignments.find((a) => a.conversationId === preExistingUnfiled.id)).toBeUndefined();

    // A brand-new Bot communication thread after restart still reuses the original shared folder ID.
    const fromAAfterRestart = connectExchange(hostA, [hostB]);
    const commAfterRestart: any = await fromAAfterRestart.local(
      req("示例主机乙", "beta", "resolve", { newConversation: "Post-Restart Thread" }),
      "alpha",
      guard,
      true,
    );
    const finalFolders = await hostB.conversationFolders.read("owner");
    expect(finalFolders.folders.map((f) => f.id)).toEqual([sharedId, "custom-project"]);
    expect(finalFolders.assignments.find((a) => a.conversationId === commAfterRestart.conversationId)?.folderId).toBe(sharedId);
    expect(finalFolders.assignments.find((a) => a.conversationId === commMovedCustom.conversationId)?.folderId).toBe("custom-project");
    expect(finalFolders.assignments.find((a) => a.conversationId === commMovedUnfiled.conversationId)).toBeUndefined();
  });

  it("reuses a user-renamed shared folder and recreates one shared folder after deletion without migrating existing chats", async () => {
    await hostA.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha", targetBot: "alpha2" }, guard);

    const first: any = await hostA.botMessages.local(req("示例主机甲", "alpha2", "resolve"), "alpha", guard, true);
    const state1 = await hostA.conversationFolders.read("owner");
    const firstFolderId = state1.folders[0]!.id;

    // Renaming the shared folder keeps its host-local identity; new chats reuse the renamed folder.
    const renamed = await hostA.conversationFolders.change("owner", {
      type: "rename",
      id: firstFolderId,
      name: "自动化协同",
      revision: state1.revision,
    });
    const second: any = await hostA.botMessages.local(
      req("示例主机甲", "alpha2", "resolve", { newConversation: "After Rename" }),
      "alpha",
      guard,
      true,
    );
    const state2 = await hostA.conversationFolders.read("owner");
    expect(state2.folders).toEqual([{ id: firstFolderId, name: "自动化协同" }]);
    expect(state2.assignments.find((a) => a.conversationId === second.conversationId)?.folderId).toBe(firstFolderId);
    expect(state2.revision).toBeGreaterThan(renamed.revision);

    // Deleting the shared folder leaves existing conversations in Unfiled.
    const afterDelete = await hostA.conversationFolders.change("owner", {
      type: "delete",
      id: firstFolderId,
      revision: state2.revision,
    });
    expect(afterDelete.folders).toHaveLength(0);
    expect(afterDelete.assignments).toHaveLength(0);
    expect(await hostA.store.db.get("SELECT value FROM meta WHERE key=?", [botCommsSharedFolderKey("owner")])).toBeUndefined();

    // Re-resolving / messaging existing conversations does NOT recreate the deleted folder.
    await hostA.botMessages.local(req("示例主机甲", "alpha2", "resolve"), "alpha", guard, true);
    await hostA.botMessages.local(req("示例主机甲", "alpha2", "send", { text: "Still unfiled", attachments: [] }, first.conversationId), "alpha", guard, true);
    const afterExistingActivity = await hostA.conversationFolders.read("owner");
    expect(afterExistingActivity.folders).toHaveLength(0);
    expect(afterExistingActivity.assignments).toHaveLength(0);

    // Creating a genuinely NEW communication conversation recreates ONE shared folder for the new chat only.
    const thirdReqId = randomUUID();
    const third: any = await hostA.botMessages.local(
      req("示例主机甲", "alpha2", "resolve", { newConversation: "After Delete" }, undefined, thirdReqId),
      "alpha",
      guard,
      true,
    );
    // Retrying the exact same per-request creation does not create a duplicate folder.
    const thirdRetry: any = await hostA.botMessages.local(
      req("示例主机甲", "alpha2", "resolve", { newConversation: "After Delete" }, undefined, thirdReqId),
      "alpha",
      guard,
      true,
    );
    expect(thirdRetry.conversationId).toBe(third.conversationId);

    const state3 = await hostA.conversationFolders.read("owner");
    expect(state3.folders).toHaveLength(1);
    expect(state3.folders[0]!.id).not.toBe(firstFolderId);
    expect(state3.folders[0]!.name).toBe(BOT_COMMS_SHARED_FOLDER_NAME);
    expect(state3.assignments).toEqual([{ conversationId: third.conversationId, folderId: state3.folders[0]!.id }]);
    // Previously existing chats remain untouched in Unfiled.
    expect(state3.assignments.find((a) => a.conversationId === first.conversationId)).toBeUndefined();
    expect(state3.assignments.find((a) => a.conversationId === second.conversationId)).toBeUndefined();
  });

  it("handles pre-existing name collisions, 64-folder capacity limits, and transactional rollback cleanly", async () => {
    await hostA.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha", targetBot: "alpha2" }, guard);

    // User already owns an unrelated folder with the default name: do not hijack it, deduplicate cleanly.
    const userFolder = await hostA.conversationFolders.change("owner", {
      type: "create",
      id: "user-owned-folder",
      name: BOT_COMMS_SHARED_FOLDER_NAME,
      revision: 0,
    });
    const chat1: any = await hostA.botMessages.local(
      req("示例主机甲", "alpha2", "resolve", { newConversation: "Name Collision Chat" }),
      "alpha",
      guard,
      true,
    );
    const afterCollision = await hostA.conversationFolders.read("owner");
    expect(afterCollision.folders).toHaveLength(2);
    const shared = afterCollision.folders.find((f) => f.id !== "user-owned-folder")!;
    expect(shared.name).toBe(`${BOT_COMMS_SHARED_FOLDER_NAME} 2`);
    expect(afterCollision.assignments).toEqual([{ conversationId: chat1.conversationId, folderId: shared.id }]);

    // Transactional rollback: if shared-folder assignment throws, neither the conversation nor folder pointer is committed.
    await hostB.botMessages.grant({ sourceHost: "示例主机乙", sourceBot: "beta", targetBot: "beta2" }, guard);
    vi.spyOn(hostB.conversationFolders, "ensureAndAssignSharedFolderInTransaction").mockRejectedValueOnce(new Error("simulated_folder_write_failure"));
    await expect(
      hostB.botMessages.local(req("示例主机乙", "beta2", "resolve", { newConversation: "Rollback Chat" }), "beta", guard, true),
    ).rejects.toThrow("simulated_folder_write_failure");
    expect(await hostB.store.db.all("SELECT id FROM conversations WHERE client_action_id LIKE 'bm_%'")).toHaveLength(0);
    expect((await hostB.conversationFolders.read("owner")).folders).toHaveLength(0);
    expect(await hostB.store.db.get("SELECT value FROM meta WHERE key=?", [botCommsSharedFolderKey("owner")])).toBeUndefined();

    // 64-folder limit: new Bot communication conversation still succeeds cleanly in Unfiled without aborting.
    let rev = (await hostB.conversationFolders.read("owner")).revision;
    for (let i = 0; i < 64; i++) {
      const next = await hostB.conversationFolders.change("owner", {
        type: "create",
        id: `cap-folder-${i}`,
        name: `Folder ${i}`,
        revision: rev,
      });
      rev = next.revision;
    }
    const atCap: any = await hostB.botMessages.local(
      req("示例主机乙", "beta2", "resolve", { newConversation: "At Capacity Chat" }),
      "beta",
      guard,
      true,
    );
    expect(atCap.conversationId).toBeTruthy();
    const stateAtCap = await hostB.conversationFolders.read("owner");
    expect(stateAtCap.folders).toHaveLength(64);
    expect(stateAtCap.assignments.find((a) => a.conversationId === atCap.conversationId)).toBeUndefined();
    expect(userFolder.folders).toHaveLength(1);
  });

  it("broadcasts conversation-folders.updated before announcing the newly created conversation to connected App clients", async () => {
    const fromA = connectExchange(hostA, [hostB]);
    await hostB.botMessages.grant({ sourceHost: "示例主机甲", sourceBot: "alpha", targetBot: "beta" }, guard);

    const keys = generateKeyPairSync("ed25519");
    await bootstrapTrusted(hostB.auth, {
      deviceId: "device-live",
      name: "App",
      platform: "web",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    });
    const ws = new WebSocket(hostB.url.replace("http", "ws") + "/ws");
    const frames: any[] = [];
    const reader = nodeFrameReader();
    try {
      ws.on("message", (raw: Buffer) => {
        const frame = reader.read(raw.toString());
        if (frame) frames.push(frame);
      });
      await new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const next = async (type: string) => {
        let frame: any;
        await vi.waitFor(() => {
          const idx = frames.findIndex((f) => f.type === type);
          expect(idx).toBeGreaterThanOrEqual(0);
          frame = frames.splice(idx, 1)[0];
        });
        return frame;
      };
      const clientNonce = randomBytes(32).toString("base64url");
      ws.send(JSON.stringify({
        v: 1,
        type: "hello",
        deviceId: "device-live",
        nonce: clientNonce,
        protocolVersions: [1],
        capabilities: ["cards.v1", CONVERSATION_SYNC_CAPABILITY],
        cursors: {},
      }));
      const challenge = await next("challenge");
      ws.send(JSON.stringify({
        v: 1,
        type: "auth",
        signature: sign(null, deviceProof("device-live", challenge.nonce, clientNonce), keys.privateKey).toString("base64"),
      }));
      await next("ready");
      await next("sync.complete");
      frames.length = 0;

      const created: any = await fromA.local(
        req("示例主机乙", "beta", "resolve", { newConversation: "Live Broadcast Chat" }),
        "alpha",
        guard,
        true,
      );
      await vi.waitFor(() => {
        const foldersIdx = frames.findIndex(
          (f) => f.type === "conversation-folders.updated"
            && f.folders?.assignments?.some((a: any) => a.conversationId === created.conversationId),
        );
        const convIdx = frames.findIndex(
          (f) => f.type === "conversation.updated" && f.conversation?.id === created.conversationId,
        );
        expect(foldersIdx).toBeGreaterThanOrEqual(0);
        expect(convIdx).toBeGreaterThan(foldersIdx);
      });
    } finally {
      ws.terminate();
    }
  });
});
