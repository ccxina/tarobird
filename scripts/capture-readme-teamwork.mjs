// Documentation capture: Team work on the 1.8 canvas. Two disposable loopback Hubs ("Studio Mac" and "Build PC")
// are paired to one App through the visible pairing flow. A saved workflow on Studio Mac binds four existing
// conversations, two on each Host: handoff edges plus a review_loop return arc. The run is started from the
// real command bar and executed by the App's own Team work orchestrator. Demonstration parts, all disclosed in
// the manifest: Bot replies are scripted (published through each Hub's store, no model runs); the receiving
// Hubs' cross-host grant snapshots and the one cross-host handoff transport (passport attestation + delivery)
// are answered by this script instead of a signed Host-to-Host exchange.
// Prerequisites: npm run build && npm --prefix client run build, and ffmpeg.
// Usage: node scripts/capture-readme-teamwork.mjs [zh|en|ja ...]
//        DEMO_KEEP=/path/.noindex/raw node scripts/capture-readme-teamwork.mjs ...   (also keeps an mp4 for the overview)
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { messageHostId } from '../dist/src/hub/bot-messages.js';
import { BOT_AVATAR_DEFAULT_PREFIX } from '../dist/src/hub/bot-avatar-default.js';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { captureProvenance } from './readme-provenance.mjs';
import { recordReadmeMotion } from './readme-motion.mjs';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { anyReadmeLabel, readmeAvatars, readmeBrowserLocale, readmeFixtureProbe, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText, visibleReadmeAvatars } from './readme-appearance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'assets/product');
const { version } = JSON.parse(await readFile(path.join(root, 'client/package.json'), 'utf8'));
const provenance = await captureProvenance(root);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// [key, host (0 Studio Mac, 1 Build PC), botId, engine, model, avatar]. Avatars are the README's approved presets.
const bots = [
  ['research', 0, 'demo-tw-kimi', 'kimi', 'kimi-code/k3', readmeAvatars.kimi],
  ['writer', 0, 'demo-tw-claude', 'claude', 'claude-opus-5-5', readmeAvatars.claude],
  ['review', 1, 'demo-tw-review', 'antigravity', 'gemini-4-argon', 'blue-cloud'],
  ['launch', 1, 'demo-tw-codex', 'codex', 'gpt-6-astra', readmeAvatars.codex],
];
const copy = {
  zh: {
    hosts: ['工作室 Mac', '构建 PC'], name: '产品简报',
    botNames: { research: 'Kimi', writer: 'Claude', review: 'Antigravity', launch: 'Codex' },
    titles: { research: '用户洞察', writer: '简报写作', review: '简报审阅', launch: '发布清单' },
    extra: [['发布说明', '更新说明已整理，等你确认。'], ['视觉探索', '三版配色已放进对话，按你选的继续。']],
    roles: { research: '从访谈里提炼三个高频需求，并保留证据。', writer: '写一页产品简报和行动建议。', review: '审阅简报：通过，或列出要改的地方。', launch: '把通过的简报整理成发布清单。' },
    edges: { e1: '根据这些发现写出简报初稿。', e2: '审阅这份简报初稿。', e3: '按审阅意见修改。', e4: '把通过的简报整理成发布步骤。' },
    goal: '把本周的用户访谈整理成一份可执行的产品简报。',
    replies: {
      research: '**三个高频需求**\n\n1. 少切换：想同时看到几条对话\n2. 看进展：知道哪一步需要自己\n3. 保留思路：切换后还能接着写\n\n每项都附了访谈原话。',
      writer: '**产品简报 · 初稿**\n\n### 让协作看得见\n\n把分工、进度和结果放在同一处。附三条行动建议。',
      review: '审阅通过：结构清楚，每个需求都有证据，可以进入发布准备。',
      launch: '**发布清单**\n\n- 定稿简报并同步团队\n- 排期设计评审\n- 准备演示数据\n- 周五前完成验收',
    },
  },
  en: {
    hosts: ['Studio Mac', 'Build PC'], name: 'Product brief',
    botNames: { research: 'Kimi', writer: 'Claude', review: 'Antigravity', launch: 'Codex' },
    titles: { research: 'User insights', writer: 'Brief writing', review: 'Brief review', launch: 'Launch checklist' },
    extra: [['Release notes', 'The release notes are ready for your review.'], ['Visual exploration', 'Three palettes are in the chat. Pick one and I will continue.']],
    roles: { research: 'Find three recurring needs and keep the evidence.', writer: 'Write a one-page brief with next actions.', review: 'Review the brief: approve it or list the changes.', launch: 'Turn the approved brief into a launch checklist.' },
    edges: { e1: 'Draft the brief from these findings.', e2: 'Review this draft.', e3: 'Revise to the review notes.', e4: 'Turn the approved brief into launch steps.' },
    goal: 'Turn this week’s user interviews into an actionable product brief.',
    replies: {
      research: '**Three recurring needs**\n\n1. Less switching: see several chats at once\n2. Clear progress: know which step needs you\n3. Keep the thread: return to an unfinished draft\n\nEach comes with interview quotes.',
      writer: '**Product brief · Draft**\n\n### Make collaboration visible\n\nBring tasks, progress and results together. Three next actions attached.',
      review: 'LGTM. Approved: the structure is clear and every need has evidence. Ready for launch prep.',
      launch: '**Launch checklist**\n\n- Finalize the brief and share it\n- Schedule the design review\n- Prepare the demo data\n- Sign off by Friday',
    },
  },
  ja: {
    hosts: ['スタジオ Mac', 'ビルド PC'], name: 'プロダクトブリーフ',
    botNames: { research: 'Kimi', writer: 'Claude', review: 'Antigravity', launch: 'Codex' },
    titles: { research: 'ユーザーインサイト', writer: 'ブリーフ作成', review: 'ブリーフレビュー', launch: 'ローンチチェックリスト' },
    extra: [['リリースノート', 'リリースノートをまとめました。確認をお願いします。'], ['ビジュアル探索', '配色を 3 案、会話に置きました。選んでいただければ続けます。']],
    roles: { research: '繰り返し出てくるニーズを 3 つ見つけ、根拠を残す。', writer: '次のアクション付きの 1 ページのブリーフを書く。', review: 'ブリーフをレビュー：承認するか、修正点を挙げる。', launch: '承認されたブリーフをローンチチェックリストにする。' },
    edges: { e1: 'この発見をもとにブリーフの下書きを書く。', e2: 'この下書きをレビューする。', e3: 'レビューの指摘に沿って修正する。', e4: '承認されたブリーフをローンチ手順にする。' },
    goal: '今週のユーザーインタビューを、すぐ動けるプロダクトブリーフにまとめてください。',
    replies: {
      research: '**繰り返し出てくる 3 つのニーズ**\n\n1. 切り替えを減らす：複数の会話を同時に見たい\n2. 進み具合：どのステップに自分が必要か知りたい\n3. 流れを保つ：書きかけに戻りたい\n\nそれぞれにインタビューの発言を添えました。',
      writer: '**プロダクトブリーフ · ドラフト**\n\n### コラボレーションを見える化する\n\nタスク、進捗、結果を一か所にまとめます。次のアクションを 3 つ添えました。',
      review: 'LGTM。Approved：構成が明確で、どのニーズにも根拠があります。ローンチ準備に進めます。',
      launch: '**ローンチチェックリスト**\n\n- ブリーフを確定して共有する\n- デザインレビューを設定する\n- デモデータを用意する\n- 金曜までに承認を得る',
    },
  },
};

const locales = readmeLocaleArgs(process.argv.slice(2));
const manifestPath = path.join(output, 'teamwork-capture.json');
const browser = await chromium.launch({ headless: true });
const images = [], animations = [];
try {
  await mkdir(output, { recursive: true });
  for (const locale of locales) {
    const data = copy[locale], label = (key, ...values) => readmeText(locale, key, ...values);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'tarobird-readme-teamwork-'));
    const studio = await HubServer.start({ stateDir: path.join(temporary, 'studio'), clientDir: path.join(root, 'client/dist') });
    const build = await HubServer.start({ stateDir: path.join(temporary, 'build'), origins: [studio.url] });
    const hubs = [studio, build], contexts = [];
    let bridge;
    try {
      await studio.profile.update({ name: data.hosts[0], revision: (await studio.profile.read()).revision });
      await build.profile.update({ name: data.hosts[1], revision: (await build.profile.read()).revision });
      const hostIds = hubs.map(hub => messageHostId(hub.auth.publicKey));
      const chats = {};
      for (const [key, host, botId, engine, model, avatar] of bots) {
        const hub = hubs[host];
        await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES(?,?,?,?,?,1)', [botId, data.botNames[key], 'demo-only', engine, model]);
        await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [BOT_AVATAR_DEFAULT_PREFIX + botId, avatar]);
      }
      // Two ordinary conversations on Studio Mac so its list looks like a working Host.
      const extraChats = [];
      for (const [i, [title, text]] of data.extra.entries()) {
        const botId = bots[i][2], chat = await studio.store.createConversation('owner', [botId], title, `demo-tw-extra-${i}`);
        extraChats.push(chat);
        await studio.store.publishBotMessage(botId, { conversationId: chat.id, blocks: [{ type: 'text', text }] });
        await studio.store.markRead('owner', chat.id, Number.MAX_SAFE_INTEGER);
        await sleep(3);
      }
      for (const [key, host, botId] of bots) chats[key] = await hubs[host].store.createConversation('owner', [botId], data.titles[key], `demo-tw-${key}`);
      // The saved workflow: research -> writer -> review (cross-host) -> launch, and review => writer as a bounded review loop.
      // Studio Mac's two cards on the top row, Build PC's below: the cross-host handoff runs down, the review loop returns up.
      const position = { research: [60, 80], writer: [460, 80], review: [460, 400], launch: [860, 400] };
      const nodes = bots.map(([key, host, botId]) => ({
        id: `n_${key}`, kind: 'conversation', hostId: hostIds[host], hostPublicKey: hubs[host].auth.publicKey, hostName: data.hosts[host],
        botId, botName: data.botNames[key], conversationId: chats[key].id, conversationTitle: data.titles[key], role: data.roles[key],
        x: position[key][0], y: position[key][1],
      }));
      const edges = [
        { id: 'e1', fromNodeId: 'n_research', toNodeId: 'n_writer', relation: 'handoff', taskPrompt: data.edges.e1 },
        { id: 'e2', fromNodeId: 'n_writer', toNodeId: 'n_review', relation: 'handoff', taskPrompt: data.edges.e2 },
        { id: 'e3', fromNodeId: 'n_review', toNodeId: 'n_writer', relation: 'review_loop', taskPrompt: data.edges.e3, maxRounds: 2 },
        { id: 'e4', fromNodeId: 'n_review', toNodeId: 'n_launch', relation: 'handoff', taskPrompt: data.edges.e4 },
      ];
      const workflow = await studio.teamworks.create('owner', { requestId: 'readme-teamwork', config: { name: data.name, description: '', triggerMode: 'manual', questionPolicy: 'auto_resolve', layoutPreset: 'free', nodes, edges } });
      // 1.10 Past goals (#783): one earlier, completed run of this workflow (yesterday, no node detail kept) gives the
      // Past goals list an entry, so the recording picks the goal from it instead of typing it.
      const workflowId = (workflow.workflow ?? workflow).id, pastStart = Date.now() - 26 * 3_600_000;
      await studio.teamworks.saveRun('owner', workflowId, { run: { id: 'readme-past-run', workflowId, goal: data.goal, triggerMode: 'manual', questionPolicy: 'auto_resolve', status: 'completed', startedAt: pastStart, finishedAt: pastStart + 9 * 60_000, nodeStates: {}, edgeStates: {}, resolvedQuestions: [] } });

      // Scripted Bot replies: answer each Team work input (client id twmsg_*) in a node conversation after a short pause.
      const nodeOf = Object.fromEntries(bots.map(([key, host, botId]) => [chats[key].id, { key, hub: hubs[host], botId }]));
      const answered = new Set(), replyLog = [];
      let pace = 2600;
      bridge = setInterval(async () => {
        for (const hub of hubs) {
          const rows = await hub.store.db.all("SELECT id, conversation_id, client_msg_id FROM messages WHERE author_type='user' AND client_msg_id LIKE 'twmsg%'").catch(() => []);
          for (const row of rows) {
            const node = nodeOf[row.conversation_id];
            if (!node || answered.has(row.id)) continue;
            answered.add(row.id);
            setTimeout(async () => {
              await node.hub.store.publishBotMessage(node.botId, { conversationId: row.conversation_id, replyTo: row.id, status: 'complete', blocks: [{ type: 'text', text: data.replies[node.key] }] });
              replyLog.push(node.key);
            }, pace);
          }
        }
      }, 200);

      const errors = [], fixtureProbes = {}, transport = { grants: 0, attest: 0, handoff: 0 };
      const open = async (width, height, scale) => {
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, locale: readmeBrowserLocale(locale), timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
        contexts.push(context);
        const page = await context.newPage(); page.setDefaultTimeout(20_000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => {
          if (message.type() !== 'error') return;
          const at = new URL(message.location().url || studio.url).pathname, text = message.text();
          const probe = readmeFixtureProbe(text, at);
          if (probe) fixtureProbes[probe] = (fixtureProbes[probe] ?? 0) + 1; else errors.push(`${text} @ ${at}`);
        });
        // Receiving Hubs: every direction the workflow uses is granted, and the source Host is a network member.
        for (const [host, hub] of hubs.entries()) {
          await context.route(`${hub.url}/api/bot-messages/cross-host-grants`, async route => {
            if (route.request().method() !== 'GET') { await route.abort(); return; }
            transport.grants++;
            const other = 1 - host;
            const targets = bots.filter(bot => bot[1] === host);
            const sources = bots.filter(bot => bot[1] === other);
            await route.fulfill({ json: {
              revision: createHash('sha256').update(`readme-grants-${host}`).digest('hex'),
              host: { id: hostIds[host], name: data.hosts[host] },
              hosts: [{ id: hostIds[other], name: data.hosts[other], available: true }],
              bots: targets.map(([key, , id]) => ({ id, name: data.botNames[key], online: true })),
              grants: sources.flatMap(([, , sourceBot]) => targets.map(([, , targetBot]) => ({ sourceHost: hostIds[other], sourceBot, targetBot }))),
            } });
          });
          // Source Host: a passport for the handoff (the receiving route below accepts it without a signed exchange).
          await context.route(`${hub.url}/api/teamworks/attest`, async route => {
            transport.attest++;
            const body = route.request().postDataJSON();
            await route.fulfill({ json: { passport: { v: 1, sourceKey: hub.auth.publicKey, targetKey: body.targetKey, source: { hostId: hostIds[host], hostName: data.hosts[host], botId: body.sourceBot, botName: bots.find(bot => bot[2] === body.sourceBot)?.[0] ?? body.sourceBot, hops: 1, requestId: body.clientMsgId }, targetBot: body.targetBot, conversation: body.conversationId, method: 'POST', path: '/api/teamworks/handoff', digest: body.digest, expiresAt: Date.now() + 60_000, nonce: `readme-${transport.attest}` }, signature: 'documentation-fixture' } });
          });
          // Receiving Host: deliver the handoff into the target conversation with the same client id and source label.
          await context.route(`${hub.url}/api/teamworks/handoff`, async route => {
            transport.handoff++;
            const { intent } = route.request().postDataJSON();
            const source = intent.sources[0], sourceHost = hubs.findIndex(item => item.auth.publicKey === source.hostPublicKey);
            const sourceKey = bots.find(bot => bot[2] === source.botId)[0];
            const sent = await hub.store.sendMessage('owner', {
              conversationId: intent.conversationId, clientMsgId: intent.clientMsgId, mentions: [intent.targetBot], attachments: intent.attachments ?? [], text: intent.text, previewUrl: null,
              botSource: { hostId: hostIds[sourceHost], hostName: data.hosts[sourceHost], botId: source.botId, botName: data.botNames[sourceKey], requestId: intent.clientMsgId, hops: 1 },
            });
            await route.fulfill({ json: { messageId: sent.message.id } });
          });
        }
        await page.goto(studio.url);
        await page.getByLabel(anyReadmeLabel('主机名称')).fill(data.hosts[0]);
        await prepareReadmePairing(page, studio); await pairReadmeDevice(page, studio);
        await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor({ state: 'attached' }); // 1.10 keeps the pill in the DOM but not visible.
        await page.getByRole('button', { name: /^(?:工作台：|Workspace:|ワークスペース：)/ }).filter({ visible: true }).click();
        await page.getByRole('button', { name: anyReadmeLabel('连接另一台主机') }).click();
        await page.getByLabel(anyReadmeLabel('主机名称')).fill(data.hosts[1]);
        await page.getByLabel(anyReadmeLabel('Hub 地址')).fill(build.url);
        await prepareReadmePairing(page, build); await pairReadmeDevice(page, build);
        await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor({ state: 'attached' }); // 1.10 keeps the pill in the DOM but not visible.
        await readmePreferences(page, locale, 'conversations'); await page.reload();
        await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor({ state: 'attached' }); // 1.10 keeps the pill in the DOM but not visible.
        // Start from Studio Mac's latest conversation, the way the owner would open the App.
        const studioTab = page.getByRole('button', { name: /^(?:工作台：|Workspace:|ワークスペース：)/ }).filter({ visible: true });
        if (!(await studioTab.innerText()).includes(data.hosts[0])) {
          await studioTab.click();
          await page.getByRole('menuitemradio', { name: new RegExp(data.hosts[0]) }).or(page.getByRole('button', { name: new RegExp(`^${data.hosts[0]}`) })).first().click();
        }
        await page.locator(`.sidebar [data-conversation-id="${extraChats[0].id}"]`).filter({ visible: true }).first().click();
        await page.getByRole('heading', { name: data.extra[0][0], exact: true, level: 1 }).waitFor();
        await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].filter(img => img.getClientRects().length).map(img => img.decode().catch(() => {}))); });
        return page;
      };
      const quiet = async page => { await page.evaluate(() => { document.activeElement instanceof HTMLElement && document.activeElement.blur(); }); await page.mouse.move(2, 2); };
      const enter = async (page, zoomOut = true) => {
        await page.locator('.host-workspace:not([hidden]) .agent-bus-entry').click();
        const stage = page.getByRole('application', { name: label('工作流画布') }).or(page.getByLabel(label('工作流画布')));
        await stage.first().waitFor();
        // Team work reopens the last workflow; pick the saved one by name if the switcher shows another.
        await expect(page.locator('.teamwork-node')).toHaveCount(4);
        // Give the canvas the whole width and frame the four cards.
        await page.getByRole('button', { name: label('收起左侧会话栏'), exact: true }).click();
        await page.getByTitle(label('自适应视野'), { exact: true }).click();
        await page.waitForTimeout(300);
        // 1.10's taller command bar and the minimap sit over the fitted graph's lower right in the 1440 recording;
        // one step out clears them. The 1920 still keeps the fitted view.
        if (zoomOut) await page.getByRole('button', { name: label('缩小画布'), exact: true }).click();
        await page.waitForTimeout(450);
        return stage.first();
      };
      const nodeState = page => page.locator('.teamwork-node').evaluateAll(nodes => nodes.map(node => [...node.classList].find(c => /^is-(idle|queued|running|completed|failed|blocked|disconnected)$/.test(c))));
      const permBar = page => page.getByRole('region', { name: label('跨主机通信权限检查') });

      // ---- Motion: sidebar pill -> canvas -> goal -> run -> completed -------------------------------------------
      const page = await open(1440, 900, 1.5);
      await quiet(page); await page.waitForTimeout(500);
      const goalInput = page.getByLabel(label('Team work 总任务目标'));
      const motion = await recordReadmeMotion(page, path.join(temporary, 'motion'), path.join(output, `teamwork-demo-${locale}.gif`), async () => {
        await page.waitForTimeout(900);
        await enter(page); await quiet(page);
        await expect(permBar(page)).toHaveClass(/\bis-ready\b/);
        await page.waitForTimeout(1500);
        // Pick the goal from Past goals (1.10) rather than typing it.
        await page.getByRole('button', { name: label('查看历史目标'), exact: true }).click();
        await page.waitForTimeout(1100);
        await page.locator('.teamwork-past-goal-pick').filter({ visible: true }).first().click();
        await expect(goalInput).toHaveValue(data.goal);
        await page.mouse.move(1250, 200); // park the pointer on empty canvas so no card keeps a hover state
        await page.waitForTimeout(900);
        await page.getByRole('button', { name: label('开始执行'), exact: true }).click(); await quiet(page);
        await expect(page.locator('.teamwork-node.is-running')).toHaveCount(1, { timeout: 15_000 });
        await expect(page.locator('.teamwork-node.is-completed')).toHaveCount(4, { timeout: 60_000 });
        await page.waitForTimeout(2600);
      });
      expect(await nodeState(page)).toEqual(['is-completed', 'is-completed', 'is-completed', 'is-completed']);
      expect(replyLog).toEqual(['research', 'writer', 'review', 'launch']);
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.body.innerText)).not.toContain(os.hostname().split('.')[0]);
      animations.push({ ...motion, locale, viewport: page.viewportSize(), scale: 1.5, hosts: data.hosts, nodes: 4, edges: edges.map(edge => edge.relation), replies: replyLog, crossHostTransport: { ...transport }, consoleErrors: errors.length, fixtureCapabilityProbes: { ...fixtureProbes }, actions: ['Flow · TW sidebar pill', 'saved workflow canvas (4 conversations, 2 Hosts)', 'goal typed in the command bar', `${label('开始执行')} clicked`, 'nodes run in order and finish'], ...await readmeAppearance(page) });
      console.log(`Captured ${motion.file} (${(motion.bytes / 1048576).toFixed(2)} MiB, ${motion.duration.toFixed(1)} s, ${motion.frames} frames)`);

      // ---- Still: the same completed run at 2x ----------------------------------------------------------------
      pace = 900;
      const still = await open(1920, 1040, 2);
      await enter(still, false);
      await expect(permBar(still)).toHaveClass(/\bis-ready\b/);
      await expect(still.locator('.teamwork-node.is-completed')).toHaveCount(4, { timeout: 20_000 });
      await quiet(still); await still.waitForTimeout(800);
      const file = `teamwork-${locale}.png`;
      await still.screenshot({ path: path.join(output, file), animations: 'disabled' });
      expect(errors).toEqual([]);
      images.push({ file, locale, viewport: still.viewportSize(), scale: 2, ...await readmeAppearance(still), visibleAvatars: await visibleReadmeAvatars(still), sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
      console.log(`Captured ${file}`);
    } finally {
      clearInterval(bridge);
      for (const context of contexts) await context.close();
      await studio.close(); await build.close();
      await rm(temporary, { recursive: true, force: true });
    }
  }
  let earlier; try { earlier = JSON.parse(await readFile(manifestPath, 'utf8')); } catch {}
  const keep = items => (items ?? []).filter(item => !locales.includes(item.locale));
  await writeFile(manifestPath, JSON.stringify({
    clientVersion: version, ...provenance, captured: new Date().toISOString(),
    source: 'Built shared desktop client paired to two disposable loopback Hubs through the visible pairing flow; a real saved Team work workflow bound to four existing conversations (two per Host). The run is started from the real command bar and executed by the App’s own Team work orchestrator. Demonstration parts: Bot replies are scripted and published through each Hub’s store (no model runs); one earlier completed run of the workflow (no node detail) is seeded through the Hub store so Past goals has an entry to pick; the receiving Hubs’ cross-host grant snapshots and the single cross-host handoff transport (passport attestation and delivery) are answered by the capture script instead of a signed Host-to-Host exchange. Not native acceptance.',
    images: [...keep(earlier?.images), ...images], animations: [...keep(earlier?.animations), ...animations],
  }, null, 2) + '\n');
} finally { await browser.close(); }
