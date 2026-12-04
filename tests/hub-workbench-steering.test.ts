import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HubServer } from '../src/hub/server.js';
import { deviceProof, hashSecret } from '../src/hub/auth.js';
import { nodeFrameReader } from '../src/client-protocol/fragments-node.js';
import { WORKBENCH_CAPABILITY } from '../src/client-protocol/workbench.js';
import { WORKBENCH_DESIGN_OPEN_CAPABILITY, WORKBENCH_SLIDES_CAPABILITY } from '../src/client-protocol/workbench-design.js';
import { STEERING_WORKBENCH_CAPABILITY } from '../src/client-protocol/steering.js';
import { workbenchSteerText } from '../src/gateway/steering.js';

class Peer {
  frames: any[] = [];
  constructor(readonly ws: WebSocket) {
    const reader = nodeFrameReader();
    ws.on('message', raw => { const frame = reader.read(raw.toString()); if (frame) this.frames.push(frame); });
  }
  static async connect(url: string) {
    const peer = new Peer(new WebSocket(url));
    await new Promise<void>((r, j) => { peer.ws.once('open', r); peer.ws.once('error', j); });
    return peer;
  }
  send(frame: object) { this.ws.send(JSON.stringify({ v: 1, ...frame })); }
  async next(type: string, match: (frame: any) => boolean = () => true) {
    return until(() => {
      const i = this.frames.findIndex(f => f.type === type && match(f));
      return i < 0 ? undefined : this.frames.splice(i, 1)[0];
    });
  }
}

async function until<T>(fn: () => T | undefined | Promise<T | undefined>) {
  const deadline = Date.now() + 4000;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw Error('timed_out');
    await new Promise(r => setTimeout(r, 5));
  }
}

describe('open workbench context on explicit in-turn steering (#336)', () => {
  let dir: string, hub: HubServer, conversationId: string, desktop: { peer: Peer; token: string }, worker: Peer;
  const peers: Peer[] = [];
  const secret = 'steer-workbench-fixture-' + 'b'.repeat(40);
  const opener = { deviceId: 'desktop', windowId: 'desktop-opener' };
  const boardContext = (tabId = 'board-1', revision = 2) => ({
    target: { deviceId: 'desktop', windowId: 'desktop-wb', tabId },
    openTarget: opener,
    kind: 'whiteboard' as const,
    title: '架构白板',
    revision,
    selection: ['el-1'],
  });

  async function connectWorker(capabilities: string[]) {
    const p = await Peer.connect(hub.instanceUrl.replace(/^http/, 'ws') + '/instance');
    peers.push(p);
    p.send({ type: 'instance.hello', botId: 'bot', secret, engine: 'codex', model: '', effort: '', capabilities });
    await p.next('instance.ready');
    return p;
  }

  const steer = (body: object, token = desktop.token) => fetch(`${hub.url}/api/conversations/${conversationId}/steer`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId: 'bot', targetId: 'run-token', text: '把标题改成新版', ...body }),
  });

  let rpc = 0;
  const botRequest = (targetWorker: Peer, method: string, params: object) => {
    const id = `req_${++rpc}`;
    targetWorker.send({ type: 'instance.request', id, method, params });
    return targetWorker.next('instance.result', frame => frame.id === id);
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'steer-workbench-'));
    hub = await HubServer.start({ stateDir: dir });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Codex',?,'codex')", [hashSecret(secret)]);
    conversationId = (await hub.store.createConversation('owner', ['bot'], 'Codex Whiteboard', 'create')).id;

    const keys = generateKeyPairSync('ed25519');
    const pair = await hub.auth.pair({ deviceId: 'desktop', name: 'desktop', platform: 'web', publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }, '127.0.0.1');
    await hub.auth.approve(pair.code, 'local-owner');
    const peer = await Peer.connect(hub.url.replace(/^http/, 'ws') + '/ws');
    peers.push(peer);
    const nonce = randomBytes(32).toString('base64url');
    peer.send({ type: 'hello', deviceId: 'desktop', nonce, protocolVersions: [1], capabilities: [WORKBENCH_CAPABILITY, WORKBENCH_SLIDES_CAPABILITY, WORKBENCH_DESIGN_OPEN_CAPABILITY], cursors: {} });
    const c = await peer.next('challenge');
    peer.send({ type: 'auth', signature: sign(null, deviceProof('desktop', c.nonce, nonce), keys.privateKey).toString('base64') });
    const ready = await peer.next('ready');
    await peer.next('sync.complete');
    peer.send({ type: 'workbench.register', registration: { windowId: 'desktop-opener', generation: 'g1', conversationId, capabilities: ['design.open.v1', 'design.slides.v1'], tabs: [], visible: true } });
    peer.send({ type: 'workbench.register', registration: { windowId: 'desktop-wb', generation: 'g2', conversationId, capabilities: ['whiteboard.v1'], tabs: [{ id: 'board-1', kind: 'whiteboard', title: '架构白板', revision: 2 }], activeTabId: 'board-1', visible: true } });
    desktop = { peer, token: ready.sessionToken as string };

    worker = await connectWorker([WORKBENCH_DESIGN_OPEN_CAPABILITY, STEERING_WORKBENCH_CAPABILITY]);
    await until(async () => (await (await fetch(`${hub.url}/api/conversations/${conversationId}/workbench/targets`, { headers: { Authorization: `Bearer ${desktop.token}` } })).json()).length === 2 || undefined);
  });

  afterEach(async () => {
    for (const p of peers.splice(0)) p.ws.terminate();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('preserves open whiteboard context across steer delivery, workbench.context, and target-less commands', async () => {
    desktop.peer.send({ type: 'message.send', conversationId, clientMsgId: 'turn-1', text: '先起草架构', attachments: [], workbench: { target: opener, openTarget: opener } });
    const turnMessageId = (await worker.next('instance.message')).message.id as string;

    const replyPromise = steer({ requestId: 'steer-wb-1', workbench: boardContext() });
    const call = await worker.next('instance.call', frame => frame.method === 'steer' && frame.params.requestId === 'steer-wb-1');
    expect(call.params.workbench).toEqual(boardContext());
    worker.send({ type: 'instance.result', id: call.id, result: { outcome: 'accepted', sourceMessageId: turnMessageId } });
    const res = await replyPromise;
    expect(res.status).toBe(200);

    // The live turn's workbench.context resolves to the steered open board.
    const ctx = await botRequest(worker, 'workbench.context', { conversationId, contextMessageId: turnMessageId });
    expect(ctx.result).toEqual(boardContext());

    // Target-less workbench commands also resolve to the steered open board.
    const readPromise = botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: { requestId: 'read-1', operation: 'whiteboard.read' } });
    const cmd = await desktop.peer.next('workbench.command');
    expect(cmd.target).toEqual({ deviceId: 'desktop', windowId: 'desktop-wb', tabId: 'board-1' });
    desktop.peer.send({ type: 'workbench.receipt', dispatchId: cmd.dispatchId, receipt: { requestId: 'read-1', target: cmd.target, status: 'not_executed', error: 'test' } });
    expect((await readPromise).result).toMatchObject({ status: 'not_executed' });
  });

  it('rejects explicit imageEdit payloads, closed tabs, and opener forgery on /steer', async () => {
    const withImageEdit = await steer({
      requestId: 'steer-img-edit',
      workbench: {
        ...boardContext(),
        imageEdit: { requestId: 'ie-1', boardId: 'board-1', baseRevision: 2, originalElementId: 'el-1', attachmentIds: ['att-1'] },
      },
    });
    expect(withImageEdit.status).toBe(400);
    expect(await withImageEdit.json()).toMatchObject({ error: 'invalid_workbench_context' });

    const closedTab = await steer({ requestId: 'steer-closed-tab', workbench: boardContext('missing-board') });
    expect(closedTab.status).toBe(409);
    expect(await closedTab.json()).toMatchObject({ error: 'workbench_target_closed' });

    const openerForgery = await steer({ requestId: 'steer-opener-fake', workbench: { target: opener, openTarget: opener, kind: 'whiteboard' } });
    expect(openerForgery.status).toBe(400);
    expect(await openerForgery.json()).toMatchObject({ error: 'invalid_workbench_context' });
  });

  it('omits workbench from steer RPC for legacy workers without STEERING_WORKBENCH_CAPABILITY while still resolving workbench.context', async () => {
    const legacy = await connectWorker([WORKBENCH_DESIGN_OPEN_CAPABILITY]);
    desktop.peer.send({ type: 'message.send', conversationId, clientMsgId: 'turn-legacy', text: '旧网关测试', attachments: [], workbench: { target: opener, openTarget: opener } });
    const turnMessageId = (await legacy.next('instance.message')).message.id as string;

    const replyPromise = steer({ requestId: 'steer-legacy', workbench: boardContext() });
    const call = await legacy.next('instance.call', frame => frame.method === 'steer' && frame.params.requestId === 'steer-legacy');
    expect(call.params).not.toHaveProperty('workbench');
    legacy.send({ type: 'instance.result', id: call.id, result: { outcome: 'accepted', sourceMessageId: turnMessageId } });
    expect((await replyPromise).status).toBe(200);

    const ctx = await botRequest(legacy, 'workbench.context', { conversationId, contextMessageId: turnMessageId });
    expect(ctx.result).toEqual(boardContext());
  });

  it('formats Host open-workbench follow-up text with target, kind, title, revision, and selection', () => {
    const formatted = workbenchSteerText('conv-1', 'msg-turn-1', boardContext('board-1', 5), '把标题改成新版');
    expect(formatted).toContain('"conversationId":"conv-1"');
    expect(formatted).toContain('"contextMessageId":"msg-turn-1"');
    expect(formatted).toContain('"tabId":"board-1"');
    expect(formatted).toContain('"kind":"whiteboard"');
    expect(formatted).toContain('"revision":5');
    expect(formatted.endsWith('\n把标题改成新版')).toBe(true);
  });

  it('fails closed with workbench_input_pending while open-board steer B is in flight or uncertain instead of falling back to board A', async () => {
    desktop.peer.send({
      type: 'workbench.register',
      registration: {
        windowId: 'desktop-wb', generation: 'g2', conversationId, capabilities: ['whiteboard.v1'],
        tabs: [
          { id: 'board-a', kind: 'whiteboard', title: '白板 A', revision: 1 },
          { id: 'board-b', kind: 'whiteboard', title: '白板 B', revision: 3 },
        ],
        activeTabId: 'board-b', visible: true,
      },
    });
    await until(async () => {
      const list = await (await fetch(`${hub.url}/api/conversations/${conversationId}/workbench/targets`, { headers: { Authorization: `Bearer ${desktop.token}` } })).json();
      return list.some((w: any) => w.tabs.some((t: any) => t.id === 'board-b')) || undefined;
    });

    const boardA = boardContext('board-a', 1);
    const boardB = { ...boardContext('board-b', 3), title: '白板 B' };
    desktop.peer.send({ type: 'message.send', conversationId, clientMsgId: 'turn-ab', text: '先画白板 A', attachments: [], workbench: boardA });
    const turnMessageId = (await worker.next('instance.message')).message.id as string;

    // Start steer with board B, hold Gateway reply so B is in flight.
    const steerPromise = steer({ requestId: 'steer-b-inflight', workbench: boardB });
    const call = await worker.next('instance.call', frame => frame.method === 'steer' && frame.params.requestId === 'steer-b-inflight');

    // While B is in flight, neither workbench.context nor target-less commands may fall back to board A.
    expect((await botRequest(worker, 'workbench.context', { conversationId, contextMessageId: turnMessageId })).error).toBe('workbench_input_pending');
    expect((await botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: { requestId: 'read-pending', operation: 'whiteboard.read' } })).error).toBe('workbench_input_pending');
    expect(desktop.peer.frames.filter(frame => frame.type === 'workbench.command')).toEqual([]);

    // Once accepted, queries resolve to board B.
    worker.send({ type: 'instance.result', id: call.id, result: { outcome: 'accepted', sourceMessageId: turnMessageId } });
    expect((await steerPromise).status).toBe(200);
    expect((await botRequest(worker, 'workbench.context', { conversationId, contextMessageId: turnMessageId })).result).toEqual(boardB);

    // An uncertain (unknown) open-board steer also fails closed instead of returning an older board.
    const uncertainPromise = steer({ requestId: 'steer-b-unknown', workbench: boardA });
    const unknownCall = await worker.next('instance.call', frame => frame.method === 'steer' && frame.params.requestId === 'steer-b-unknown');
    worker.send({ type: 'instance.result', id: unknownCall.id, error: 'gateway_call_failed' });
    expect((await uncertainPromise).status).toBe(200);
    expect((await botRequest(worker, 'workbench.context', { conversationId, contextMessageId: turnMessageId })).error).toBe('workbench_input_pending');
  });

  it('retains explicit-target saved receipt idempotency on board A after switching to board B via steer', async () => {
    desktop.peer.send({
      type: 'workbench.register',
      registration: {
        windowId: 'desktop-wb', generation: 'g2', conversationId, capabilities: ['whiteboard.v1'],
        tabs: [
          { id: 'board-a', kind: 'whiteboard', title: '白板 A', revision: 2 },
          { id: 'board-b', kind: 'whiteboard', title: '白板 B', revision: 1 },
        ],
        activeTabId: 'board-b', visible: true,
      },
    });
    await until(async () => {
      const list = await (await fetch(`${hub.url}/api/conversations/${conversationId}/workbench/targets`, { headers: { Authorization: `Bearer ${desktop.token}` } })).json();
      return list.some((w: any) => w.tabs.some((t: any) => t.id === 'board-b')) || undefined;
    });

    const boardA = boardContext('board-a', 2);
    const boardB = { ...boardContext('board-b', 1), title: '白板 B' };
    desktop.peer.send({ type: 'message.send', conversationId, clientMsgId: 'turn-receipt', text: '编辑白板 A', attachments: [], workbench: boardA });
    const turnMessageId = (await worker.next('instance.message')).message.id as string;

    const patchReq = { requestId: 'patch-a-1', operation: 'whiteboard.patch', target: boardA.target, expectedRevision: 2, payload: { ops: [{ op: 'add', id: 'el1', type: 'text', text: 'A' }] } };
    const firstPatch = botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: patchReq });
    const cmd = await desktop.peer.next('workbench.command');
    // Admit and settle with saved: true receipt.
    const admitRes = await fetch(`${hub.url}/api/workbench/admit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dispatchId: cmd.dispatchId }),
    });
    expect(admitRes.status).toBe(200);
    desktop.peer.send({ type: 'workbench.receipt', dispatchId: cmd.dispatchId, receipt: { requestId: 'patch-a-1', target: cmd.target, status: 'applied', saved: true, revision: 3 } });
    expect((await firstPatch).result).toMatchObject({ status: 'applied', saved: true, revision: 3 });

    // Accept a mid-turn steer pointing to board B.
    const steerPromise = steer({ requestId: 'steer-switch-b', workbench: boardB });
    const call = await worker.next('instance.call', frame => frame.method === 'steer' && frame.params.requestId === 'steer-switch-b');
    worker.send({ type: 'instance.result', id: call.id, result: { outcome: 'accepted', sourceMessageId: turnMessageId } });
    expect((await steerPromise).status).toBe(200);

    // Re-reading the original explicit-target requestId on board A must return its saved receipt without request_id_conflict.
    const replay = await botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: patchReq });
    expect(replay.error).toBeUndefined();
    expect(replay.result).toMatchObject({ status: 'applied', saved: true, revision: 3 });

    // Target-less saved command replay + concurrent duplicate dedup: two simultaneous calls sharing the
    // same requestId must share a single flight without dispatching twice or writing not_executed to meta.
    const targetlessReq = { requestId: 'patch-targetless-1', operation: 'whiteboard.patch', expectedRevision: 3, payload: { ops: [{ op: 'add', id: 'el2', type: 'text', text: 'B-targetless' }] } };
    const tlFirst = botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: targetlessReq });
    const tlConcurrent = botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: targetlessReq });
    const tlCmd = await desktop.peer.next('workbench.command', frame => frame.request?.requestId === 'patch-targetless-1');
    expect(tlCmd.target).toEqual(boardB.target);
    expect((await fetch(`${hub.url}/api/workbench/admit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dispatchId: tlCmd.dispatchId }),
    })).status).toBe(200);
    desktop.peer.send({ type: 'workbench.receipt', dispatchId: tlCmd.dispatchId, receipt: { requestId: 'patch-targetless-1', target: tlCmd.target, status: 'applied', saved: true, revision: 4 } });
    const [tlRes1, tlRes2] = await Promise.all([tlFirst, tlConcurrent]);
    expect(tlRes1.result).toMatchObject({ status: 'applied', saved: true, revision: 4 });
    expect(tlRes2.result).toEqual(tlRes1.result);

    // Hold a steer back to board A in flight.
    const backSteer = steer({ requestId: 'steer-back-a', workbench: boardA });
    const backCall = await worker.next('instance.call', frame => frame.method === 'steer' && frame.params.requestId === 'steer-back-a');
    // Re-reading already-saved target-less requestId while steer is in flight returns its saved receipt.
    const replayDuringFlight = await botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: targetlessReq });
    expect(replayDuringFlight.error).toBeUndefined();
    expect(replayDuringFlight.result).toMatchObject({ status: 'applied', saved: true, revision: 4 });
    // A brand-new target-less requestId while steer is in flight still fails closed.
    const freshDuringFlight = await botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: { requestId: 'fresh-during-flight', operation: 'whiteboard.read' } });
    expect(freshDuringFlight.error).toBe('workbench_input_pending');
    // Accept steer back to board A.
    worker.send({ type: 'instance.result', id: backCall.id, result: { outcome: 'accepted', sourceMessageId: turnMessageId } });
    expect((await backSteer).status).toBe(200);
    // Re-reading original target-less requestId after switching to A returns saved receipt without request_id_conflict.
    const replayAfterSwitch = await botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: targetlessReq });
    expect(replayAfterSwitch.error).toBeUndefined();
    expect(replayAfterSwitch.result).toMatchObject({ status: 'applied', saved: true, revision: 4 });
    // Reusing the same requestId with modified payload still throws request_id_conflict.
    const conflicted = await botRequest(worker, 'workbench.command', { conversationId, contextMessageId: turnMessageId, request: { ...targetlessReq, expectedRevision: 99 } });
    expect(conflicted.error).toBe('request_id_conflict');
  });

  it('Gateway app_capability reads updated steered board context via workbench.context and fails closed while pending', async () => {
    const { GatewayChannel } = await import('../src/gateway/channel.js');
    const { createAppPlatformTools } = await import('../src/gateway/app-tools.js');
    const { STEERING_WORKBENCH_CAPABILITY } = await import('../src/client-protocol/steering.js');
    const { WORKBENCH_CAPABILITY } = await import('../src/client-protocol/workbench.js');

    const dir = await mkdtemp(path.join(os.tmpdir(), 'gateway-wb-cap-'));
    try {
      let liveContext: unknown = { target: { deviceId: 'dev1', windowId: 'win1' }, openTarget: { deviceId: 'dev1', windowId: 'win1' } };
      let pending = false;
      let timeoutRpc = false;
      const transport: any = {
        options: { stateDir: dir },
        capabilities: [WORKBENCH_CAPABILITY, STEERING_WORKBENCH_CAPABILITY],
        onMessage: null,
        onCall: null,
        connect: async () => undefined,
        request: async () => null,
        requestLive: async (method: string) => {
          if (method === 'workbench.context') {
            if (pending) throw new Error('workbench_input_pending');
            if (timeoutRpc) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
            return liveContext;
          }
          return null;
        },
        ack: async () => undefined,
        reconnectAfterDeliveryFailure: () => undefined,
      };
      const channel = new GatewayChannel(transport);
      const boardB = { target: { deviceId: 'dev1', windowId: 'win1', tabId: 'board-b' }, kind: 'whiteboard', title: '白板 B', revision: 2 };
      let initialText = '';
      let pendingText = '';
      let timeoutText = '';
      let updatedText = '';
      channel.on('message', async () => {
        const abortSignal = new AbortController().signal;
        const tools = createAppPlatformTools({
          channel,
          stateDir: dir,
          conversationId: 'conv1',
          receipts: { run: async (_k, fn) => fn() },
          signal: abortSignal,
        });
        initialText = (await tools.call({ name: 'app_capability', arguments: { topic: 'browser' }, sessionId: 's1', callId: 'c1', abortSignal })).text;
        pending = true;
        pendingText = (await tools.call({ name: 'app_capability', arguments: { topic: 'browser' }, sessionId: 's1', callId: 'c2', abortSignal })).text;
        pending = false;
        liveContext = boardB;
        updatedText = (await tools.call({ name: 'app_capability', arguments: { topic: 'browser' }, sessionId: 's1', callId: 'c3', abortSignal })).text;
        // Inject an RPC timeout after STEERING_WORKBENCH_CAPABILITY is negotiated: must fail closed
        // as unavailable instead of falling back to the stale Turn-1 opener-only context.
        timeoutRpc = true;
        timeoutText = (await tools.call({ name: 'app_capability', arguments: { topic: 'browser' }, sessionId: 's1', callId: 'c4', abortSignal })).text;
      });
      await transport.onMessage(
        { id: 'msg1', conversationId: 'conv1', authorType: 'user', authorId: 'owner', blocks: [{ type: 'text', text: 'start' }], createdAt: Date.now(), status: 'complete' },
        { id: 'conv1', type: 'direct', title: 'Chat', ownerId: 'owner', botIds: ['alpha'], createdAt: Date.now(), archived: false },
        undefined,
        undefined,
        liveContext,
      );
      await until(() => timeoutText || undefined);
      expect(initialText).toContain('"openTarget":{"deviceId":"dev1","windowId":"win1"}');
      expect(initialText).not.toContain('board-b');
      expect(pendingText).toContain('"workbenchContextPending":true');
      expect(pendingText).toContain('"operationsAllowed":false');
      expect(updatedText).toContain('"tabId":"board-b"');
      expect(timeoutText).toContain('"workbenchContextOmitted":"unavailable"');
      expect(timeoutText).toContain('"operationsAllowed":false');
      expect(timeoutText).not.toContain('"openTarget"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
