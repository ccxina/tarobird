import { expect, test, type Page } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block" });

interface CapturedSubmit {
  host: string;
  frame: {
    v: number;
    type: string;
    conversationId: string;
    messageId: string;
    actionId: string;
    values: Record<string, unknown>;
    clientActionId: string;
  };
}

async function captureSubmits(page: Page) {
  await page.addInitScript(() => {
    const list: unknown[] = [];
    Object.assign(window, { teamworkInlineSubmits: list });
    window.addEventListener("teamwork-inline-submit", event => {
      list.push((event as CustomEvent).detail);
    });
  });
  return () =>
    page.evaluate(
      () =>
        (window as unknown as { teamworkInlineSubmits: CapturedSubmit[] })
          .teamworkInlineSubmits,
    );
}

const LOCALE_LABELS = {
  zh: {
    oneWaiting: "1 个节点在等你",
    twoWaiting: "2 个节点在等你",
    cardLabel: "待你处理的节点",
    submitContinue: "提交并继续",
    openConversation: "打开原对话",
    collapse: "先收起",
    resume: "继续作答",
    draftKept: "已保留草稿",
    ownerConfirmBadge: "本人确认 · 永不代答",
    singleBadge: "单选",
    trustDesktop: "以你的本人身份记入原对话，提交后继续下游节点",
    trustMobile: "以你本人身份提交并继续",
    downstreamDesktop: "下游「封面设计」「发布准备」已暂停，等待你提交后自动继续",
    downstreamMobile: "提交后自动交接给「封面设计」",
    q1Choice: "3 分钟深度拆解",
    q2Choice: "先看成片再手动确认",
    noteText: "开场 5 秒保留原声，字幕用白底黑字",
    answerBtn: "去回答",
    stoppedBanner: "本次运行已停止，答案未提交，你填写的内容已保留",
    failedBanner: "本次运行失败，答案未提交，你填写的内容已保留",
    handled: "已处理",
  },
  en: {
    oneWaiting: "1 node waiting for you",
    twoWaiting: "2 nodes waiting for you",
    cardLabel: "Nodes waiting for your response",
    submitContinue: "Submit & continue",
    openConversation: "Open conversation",
    collapse: "Collapse",
    resume: "Resume answering",
    draftKept: "Draft kept",
    ownerConfirmBadge: "Owner only · Never auto-answered",
    singleBadge: "Single choice",
    trustDesktop: "Recorded as your own reply in the original chat; downstream nodes continue after submit",
    trustMobile: "Submit as yourself & continue",
    downstreamDesktop: 'Downstream "Cover Design", "Publish Prep" paused · resumes after you submit',
    downstreamMobile: 'Hands off to "Cover Design" after submit',
    q1Choice: "3-min deep dive",
    q2Choice: "Review final cut first",
    noteText: "Keep 5s ambient audio and white subtitle bar",
    answerBtn: "Answer",
    stoppedBanner: "This run was stopped. Your answers were not submitted, and your draft has been preserved.",
    failedBanner: "This run failed. Your answers were not submitted, and your draft has been preserved.",
    handled: "Handled",
  },
  ja: {
    oneWaiting: "1 件のノードが回答待ち",
    twoWaiting: "2 件のノードが回答待ち",
    cardLabel: "対応待ちのノード",
    submitContinue: "送信して続行",
    openConversation: "会話を開く",
    collapse: "折りたたむ",
    resume: "回答を再開",
    draftKept: "下書きを保持",
    ownerConfirmBadge: "本人確認・自動代理なし",
    singleBadge: "単一選択",
    trustDesktop: "あなたの本人名義で元の会話に記録され、送信後に下流ノードが続行します",
    trustMobile: "本人名義で送信して続行",
    downstreamDesktop: "下流の「サムネ制作」「公開準備」は一時停止中です。送信すると自動で続行します",
    downstreamMobile: "送信後に「サムネ制作」へ自動引き継ぎ",
    q1Choice: "3分解説版",
    q2Choice: "完成品を確認してから判断",
    noteText: "冒頭5秒は原音を残し、白背景・黒文字の字幕にする",
    answerBtn: "回答する",
    stoppedBanner: "この実行は停止されました。回答は送信されておらず、入力内容は保持されています。",
    failedBanner: "この実行は失敗しました。回答は送信されておらず、入力内容は保持されています。",
    handled: "対応済み",
  },
} as const;

test.describe("Team work inline question & confirmation answering (Scheme C)", () => {
  let server: Awaited<ReturnType<typeof createServer>>;
  let baseUrl = "";

  test.beforeAll(async () => {
    server = await createServer({
      optimizeDeps: { entries: ["e2e/fixtures/teamwork-canvas.tsx"] },
      server: { port: 0, host: "127.0.0.1", hmr: false },
    });
    await server.listen();
    baseUrl = `${server.resolvedUrls!.local[0]}e2e/fixtures/teamwork-canvas.html`;
  });

  test.afterAll(async () => {
    await server.close();
  });

  for (const [lang, viewport] of [
    ["zh", { width: 1320, height: 800 }],
    ["en", { width: 1320, height: 800 }],
    ["ja", { width: 1320, height: 800 }],
    ["zh", { width: 390, height: 780 }],
    ["en", { width: 390, height: 780 }],
    ["ja", { width: 390, height: 780 }],
  ] as const) {
    const isPhone = viewport.width <= 400;
    const labels = LOCALE_LABELS[lang];

    test(`Scheme C focus card / bottom sheet with side-by-side questions, collapse draft preservation, and auto-collapse (${lang}, ${isPhone ? "mobile 390px" : "desktop 1320px"})`, async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on("pageerror", err => errors.push(err.message));
      const readSubmits = await captureSubmits(page);

      await page.setViewportSize(viewport);
      const theme = lang === "en" && !isPhone ? "&theme=dark" : "";
      await page.goto(`${baseUrl}?inlineQuestions=1&showcase=1&lang=${lang}${theme}`);

      // Top waiting pill is visible inside the viewport on both desktop and phone.
      const waitingPill = page.getByRole("button", { name: labels.oneWaiting });
      await expect(waitingPill).toBeVisible();
      const pillBox = (await waitingPill.boundingBox())!;
      expect(pillBox.x).toBeGreaterThanOrEqual(0);
      expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(viewport.width + 0.5);

      // Click the top pill to open the Scheme C focus card without leaving Team work.
      await waitingPill.click();
      await expect(page.getByTestId("opened-conv")).toHaveCount(0);

      const card = page.getByTestId("teamwork-focus-card");
      await expect(card).toBeVisible();

      // Active waiting pill keeps solid amber background + white text even while hovered.
      await waitingPill.hover();
      await expect.poll(() =>
        waitingPill.evaluate(el => {
          const style = getComputedStyle(el);
          return { bg: style.backgroundColor, color: style.color };
        }),
      ).toEqual({ bg: "rgb(217, 119, 6)", color: "rgb(255, 255, 255)" });

      // Both questions are visible simultaneously (no "下一题" stepper), with owner-confirm badge & footer trust line.
      const qFieldsets = card.locator(".teamwork-focus-q");
      await expect(qFieldsets).toHaveCount(2);
      await expect(card.getByText(labels.singleBadge)).toBeVisible();
      await expect(card.getByText(labels.ownerConfirmBadge)).toBeVisible();
      await expect(card.getByRole("button", { name: labels.submitContinue })).toBeVisible();
      await expect(card.getByRole("button", { name: /下一题|Next|次へ/ })).toHaveCount(0);

      if (!isPhone) {
        // Desktop: centered above the bottom command bar (zero overlap!), max-width <= 780px,
        // 2-column side-by-side questions, and all canvas nodes visible above the card!
        await expect(card.getByText(labels.downstreamDesktop)).toBeVisible();
        await expect(card.getByText(labels.trustDesktop)).toBeVisible();

        const cardBox = (await card.boundingBox())!;
        const cmdBox = (await page.locator(".teamwork-command-bar").boundingBox())!;
        expect(cardBox.width).toBeLessThanOrEqual(781);
        expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(cmdBox.y + 1);

        // Two questions sit side-by-side in 2 columns.
        const q0Box = (await qFieldsets.nth(0).boundingBox())!;
        const q1Box = (await qFieldsets.nth(1).boundingBox())!;
        expect(q1Box.x).toBeGreaterThan(q0Box.x + 80);
        expect(Math.abs(q1Box.y - q0Box.y)).toBeLessThan(24);

        // Waiting canvas node sits clearly visible above the focus card.
        await expect.poll(async () => {
          const nodeBox = await page.locator('.teamwork-node[data-node-id="node_mac_arch"]').boundingBox();
          const cBox = await card.boundingBox();
          return !!nodeBox && !!cBox && nodeBox.y >= 40 && nodeBox.y + nodeBox.height <= cBox.y + 4;
        }).toBe(true);
      } else {
        // Mobile: bottom sheet anchored at bottom (<= 62vh), questions stacked vertically,
        // upper half of viewport still reveals the waiting strip + waiting canvas node!
        await expect(card.getByText(labels.downstreamMobile)).toBeVisible();
        await expect(card.getByText(labels.trustMobile)).toBeVisible();

        const cardBox = (await card.boundingBox())!;
        expect(cardBox.x).toBeGreaterThanOrEqual(0);
        expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(viewport.width + 0.5);
        expect(cardBox.height).toBeLessThanOrEqual(viewport.height * 0.65);
        expect(cardBox.y).toBeGreaterThan(viewport.height * 0.32);

        const q0Box = (await qFieldsets.nth(0).boundingBox())!;
        const q1Box = (await qFieldsets.nth(1).boundingBox())!;
        expect(q1Box.y).toBeGreaterThan(q0Box.y + 20);

        await expect.poll(async () => {
          const nodeBox = await page.locator('.teamwork-node[data-node-id="node_mac_arch"]').boundingBox();
          const cBox = await card.boundingBox();
          return !!nodeBox && !!cBox && nodeBox.y + nodeBox.height <= cBox.y + 8;
        }).toBe(true);
      }

      // Select answers for BOTH questions + enter optional supplementary note.
      await card.getByLabel(labels.q1Choice).check();
      await card.getByLabel(labels.q2Choice).check();
      const noteInput = card.locator('textarea[name="q0_other"]');
      await noteInput.fill(labels.noteText);

      // Collapse ("先收起") preserves drafts cleanly without submitting!
      await card.getByRole("button", { name: labels.collapse }).click();
      await expect(card).toHaveCount(0);
      expect(await readSubmits()).toHaveLength(0);

      // Compact collapsed resume bar appears with Draft Kept badge and reopens cleanly!
      const resumeBtn = page.getByRole("button", { name: labels.resume });
      await expect(resumeBtn).toBeVisible();
      await expect(page.getByText(labels.draftKept)).toBeVisible();
      await resumeBtn.click();
      await expect(card).toBeVisible();
      await expect(card.getByLabel(labels.q1Choice)).toBeChecked();
      await expect(card.getByLabel(labels.q2Choice)).toBeChecked();
      await expect(card.locator('textarea[name="q0_other"]')).toHaveValue(labels.noteText);

      // Secondary "Open conversation" works cleanly on both desktop and mobile.
      await card.getByRole("button", { name: labels.openConversation }).click();
      await expect(page.getByTestId("opened-conv")).toHaveText("host_mac:conv_arch");

      // Single-click "提交并继续" submits all answers via real owner interaction.submit!
      const submitBtn = card.getByRole("button", { name: labels.submitContinue });
      // The warm-grey accent pairs a pale fill with dark text, including on hover.
      await expect(submitBtn).toHaveCSS("background-color", "rgb(231, 226, 220)");
      await submitBtn.hover();
      await expect(submitBtn).toHaveCSS("background-color", "rgb(219, 213, 206)");
      await expect(submitBtn.locator("span")).toHaveCSS("color", "rgb(81, 76, 69)");
      await expect(submitBtn.locator("svg")).toHaveCSS("stroke", "rgb(81, 76, 69)");
      await submitBtn.click();

      await expect.poll(async () => (await readSubmits()).length).toBe(1);
      const sent = (await readSubmits())[0]!;
      expect(sent.host).toBe("mac");
      expect(sent.frame).toMatchObject({
        v: 1,
        type: "interaction.submit",
        conversationId: "conv_arch",
        messageId: "msg_inline_q1",
        actionId: "act_inline_submit_q1",
        values: {
          // Core keeps one answer per single-select question, so the note travels with the pick.
          q0: "",
          q0_other: `${labels.q1Choice}, ${labels.noteText}`,
          q1: "0",
        },
      });

      // Auto-collapse on completion: waiting pill clears and focus card collapses automatically!
      await expect(page.getByRole("button", { name: labels.oneWaiting })).toHaveCount(0);
      await expect(card).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }

  test("answers multi-select + single-select + supplementary note in one Submit & continue click", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&lang=zh`);

    await page.getByRole("button", { name: "1 个节点在等你" }).click();
    const card = page.getByTestId("teamwork-focus-card");
    await expect(card).toBeVisible();

    // Both Q1 (single-select) and Q2 (multi-select) visible together with no stepper.
    await expect(card.getByText("1. 主视频希望多长？")).toBeVisible();
    await expect(card.getByText("2. 需要包含哪些画面风格？")).toBeVisible();
    await card.getByLabel("60 秒精剪版").check();
    await card.getByLabel("信息图动画").check();
    await card.getByLabel("手绘分镜").check();
    await card.locator('textarea[name="q1_other"]').fill("结尾加 3 秒定版字幕");

    await card.getByRole("button", { name: "提交并继续" }).click();
    await expect.poll(async () => (await readSubmits()).length).toBe(1);
    expect((await readSubmits())[0]).toMatchObject({
      host: "mac",
      frame: {
        v: 1,
        type: "interaction.submit",
        conversationId: "conv_arch",
        messageId: "msg_inline_q1",
        actionId: "act_inline_submit_q1",
        values: {
          q0: "0",
          q0_other: "",
          q1: ["0", "2"],
          q1_other: "结尾加 3 秒定版字幕",
        },
      },
    });
    await expect(card).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("preserves user drafts and shows stopped status banner without 'Handled' when run stops while focus card is open (m1 stopped)", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&showcase=1&lang=zh`);

    await page.getByRole("button", { name: "1 个节点在等你" }).click();
    const card = page.getByTestId("teamwork-focus-card");
    await expect(card).toBeVisible();

    // Fill out selections & supplementary note before stopping the run.
    await card.getByLabel("3 分钟深度拆解").check();
    await card.locator('textarea[name="q0_other"]').fill("保留开场 5 秒原声");

    // Click the real Stop button in the bottom command bar while the focus card is open!
    await page.locator(".teamwork-command-bar").getByRole("button", { name: "停止" }).click();

    // Focus card MUST remain open with stopped banner, NEVER show "已处理" / "工作流正在继续",
    // preserve draft selection + note, disable "提交并继续", and keep "打开原对话" & "先收起" usable!
    await expect(card).toBeVisible();
    await expect(card.getByText("本次运行已停止，答案未提交，你填写的内容已保留")).toBeVisible();
    await expect(card).not.toContainText("已处理");
    await expect(card).not.toContainText("工作流正在继续");
    await expect(card.getByLabel("3 分钟深度拆解")).toBeChecked();
    await expect(card.locator('textarea[name="q0_other"]')).toHaveValue("保留开场 5 秒原声");
    await expect(card.getByRole("button", { name: "提交并继续" })).toBeDisabled();

    const openConvBtn = card.getByRole("button", { name: "打开原对话" });
    await expect(openConvBtn).toBeEnabled();
    await openConvBtn.click();
    await expect(page.getByTestId("opened-conv")).toHaveText("host_mac:conv_arch");

    const collapseBtn = card.getByRole("button", { name: "先收起" });
    await expect(collapseBtn).toBeEnabled();
    await collapseBtn.click();
    await expect(card).toHaveCount(0);
    expect(await readSubmits()).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test("preserves user drafts and shows failed status banner without 'Handled' when run fails while focus card is open (m1 failed)", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&showcase=1&lang=zh`);

    await page.getByRole("button", { name: "1 个节点在等你" }).click();
    const card = page.getByTestId("teamwork-focus-card");
    await expect(card).toBeVisible();
    await card.getByLabel("60 秒快节奏").check();
    await card.locator('textarea[name="q0_other"]').fill("失败前保留的备注");

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("teamwork-inline-terminate-run", {
          detail: { status: "failed", nodeId: "node_mac_arch" },
        }),
      );
    });

    await expect(card.getByText("本次运行失败，答案未提交，你填写的内容已保留")).toBeVisible({
      timeout: 5_000,
    });
    await expect(card).not.toContainText("已处理");
    await expect(card).not.toContainText("工作流正在继续");
    await expect(card.getByLabel("60 秒快节奏")).toBeChecked();
    await expect(card.locator('textarea[name="q0_other"]')).toHaveValue("失败前保留的备注");
    await expect(card.getByRole("button", { name: "提交并继续" })).toBeDisabled();
    await expect(card.getByRole("button", { name: "打开原对话" })).toBeEnabled();
    await expect(card.getByRole("button", { name: "先收起" })).toBeEnabled();
    expect(await readSubmits()).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test("handles a multi-node cross-Host queue (question + confirmation), auto-advances, and auto-collapses after final node", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&multiWaiting=1`);

    const twoPill = page.getByRole("button", { name: "2 个节点在等你" });
    await expect(twoPill).toBeVisible();

    // Node card cue ("去回答") opens the centered focus card without leaving Team work.
    const firstNode = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
    await expect(firstNode).toContainText("等你回答");
    await firstNode.getByRole("button", { name: "去回答" }).click();
    await expect(page.getByTestId("opened-conv")).toHaveCount(0);

    const card = page.getByTestId("teamwork-focus-card");
    await expect(card).toBeVisible();
    await expect(card.getByRole("tab")).toHaveCount(2);

    // Answer Node 1's 2 questions side-by-side in one click.
    await card.getByLabel("3 分钟深度版").check();
    await card.getByLabel("实拍穿插").check();
    await card.getByRole("button", { name: "提交并继续" }).click();

    await expect.poll(async () => (await readSubmits()).length).toBe(1);
    expect((await readSubmits())[0]!.frame.messageId).toBe("msg_inline_q1");

    // Top badge decrements to "1 个节点在等你" and card auto-advances to Node 2's confirmation card!
    await expect(page.getByRole("button", { name: "1 个节点在等你" })).toBeVisible();
    await expect(card).toContainText("Windows 编译测试 (Build PC)");
    await expect(card).toContainText("本人确认 · 永不代答");
    await expect(card).toContainText("即将发布视频成片到公开频道");

    const allowBtn = card.getByRole("button", { name: "允许此次" });
    const denyBtn = card.getByRole("button", { name: "拒绝" });
    await expect(allowBtn).toBeVisible();
    await expect(denyBtn).toBeVisible();

    // Owner confirms Node 2 directly inside Team work.
    await allowBtn.hover();
    await allowBtn.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    await expect(allowBtn).toHaveCSS("background-color", "rgb(17, 24, 39)");
    await expect(allowBtn).toHaveCSS("color", "rgb(255, 255, 255)");
    await allowBtn.click();
    await expect.poll(async () => (await readSubmits()).length).toBe(2);
    expect((await readSubmits())[1]).toMatchObject({
      host: "win",
      frame: {
        type: "interaction.submit",
        conversationId: "conv_build",
        messageId: "msg_inline_appr2",
        actionId: "act_inline_allow_publish",
      },
    });

    // Both nodes resolved -> top badge disappears AND focus card auto-collapses!
    await expect(page.getByRole("button", { name: /个节点在等你/ })).toHaveCount(0);
    await expect(card).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("handles offline Host safely (disabled controls + note) and external resolution without double-submitting", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&multiWaiting=1&offlineWin=1`);

    await page.getByRole("button", { name: "2 个节点在等你" }).click();
    const card = page.getByTestId("teamwork-focus-card");
    await expect(card).toBeVisible();

    // Switch to the offline Build PC node -> controls must be disabled with a clear offline notice.
    await card.getByRole("tab", { name: /Windows 编译测试/ }).click();
    await expect(card).toContainText("主机「Build PC」当前离线");
    await expect(card.getByRole("button", { name: "允许此次" })).toBeDisabled();
    await expect(card.getByRole("button", { name: "拒绝" })).toBeDisabled();
    expect(await readSubmits()).toHaveLength(0);

    // Switch back to Studio Mac node, then simulate answering it from another device!
    await card.getByRole("tab", { name: /架构方案评审/ }).click();
    await expect(card.getByText("1. 主视频希望多长？")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("teamwork-inline-external-resolve", {
          detail: { host: "mac", conversationId: "conv_arch", messageId: "msg_inline_q1" },
        }),
      );
    });

    // Waiting count drops from 2 to 1 and auto-advances cleanly with zero submits sent!
    await expect(page.getByRole("button", { name: "1 个节点在等你" })).toBeVisible();
    await card.getByRole("tab", { name: /架构方案评审/ }).click();
    await expect(card.getByText("已处理", { exact: true }).first()).toBeVisible();
    await expect(card.getByRole("button", { name: "提交并继续" })).toHaveCount(0);
    expect(await readSubmits()).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test("pauses a live pause_branch orchestrator run, answers inline via interaction.submit, auto-collapses, and resumes downstream execution", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?liveRun=1`);

    await page.getByLabel("提问处理方式").selectOption("pause_branch");
    await page.getByLabel("Team work 总任务目标").fill("验证暂停分支并在画布内直接回答后继续执行");
    await page.getByRole("button", { name: "开始执行" }).click();

    const pill = page.getByRole("button", { name: "1 个节点在等你" });
    await expect(pill).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.teamwork-node[data-node-id="node_win_build"]')).not.toHaveClass(/is-completed/);

    await pill.click();
    const card = page.getByTestId("teamwork-focus-card");
    await expect(card).toBeVisible();
    await expect(card.getByText("1. 默认采用哪种持久化方案？")).toBeVisible();
    await card.getByLabel("SQLite 持久化（推荐）").check();
    await card.getByRole("button", { name: "提交并继续" }).click();

    await expect.poll(async () => (await readSubmits()).length).toBe(1);
    expect((await readSubmits())[0]).toMatchObject({
      host: "mac",
      frame: {
        v: 1,
        type: "interaction.submit",
        conversationId: "conv_arch",
        messageId: "msg_q_live_1",
        actionId: "act_live_submit_1",
        values: { q0: "1", q0_other: "" },
      },
    });

    await expect(page.getByRole("button", { name: /个节点在等你/ })).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2, { timeout: 10_000 });
    await expect(page.locator('.teamwork-node[data-node-id="node_mac_arch"]')).toContainText("架构方案已定稿");
    await expect(page.locator('.teamwork-node[data-node-id="node_mac_arch"]')).not.toContainText("已提交");
    await expect(page.getByTestId("opened-conv")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("keeps uncached HTTP-loaded inline cards alive across conn.subscribe() streaming bursts and Submit", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&uncached=1`);

    const pill = page.getByRole("button", { name: "1 个节点在等你" });
    await expect(pill).toBeVisible();
    await pill.click();

    const card = page.getByTestId("teamwork-focus-card");
    await expect(card.getByText("1. 主视频希望多长？")).toBeVisible();

    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("teamwork-inline-stream-noise", { detail: { host: "mac" } }));
      });
      await page.waitForTimeout(80);
      await expect(card.getByText("1. 主视频希望多长？")).toBeVisible();
      await expect(card.getByText("暂时无法在此加载完整提问卡片")).toHaveCount(0);
    }

    await card.getByLabel("60 秒精剪版").check();
    await card.getByLabel("信息图动画").check();
    await card.getByRole("button", { name: "提交并继续" }).click();

    await expect(card.getByText("暂时无法在此加载完整提问卡片")).toHaveCount(0);
    await expect.poll(async () => (await readSubmits()).length).toBe(1);
    await expect(page.getByRole("button", { name: /个节点在等你/ })).toHaveCount(0, { timeout: 6_000 });
    await expect(card).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("merges Host-runner workflow bindings during remote polling so newly-bound bot nodes load inline cards and Open conversation", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const readSubmits = await captureSubmits(page);

    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&unboundHostRunner=1`);

    await expect(page.getByRole("button", { name: /个节点在等你/ })).toHaveCount(0);

    await page.evaluate(() => {
      window.dispatchEvent(new Event("teamwork-host-runner-bind"));
    });

    const pill = page.getByRole("button", { name: "1 个节点在等你" });
    await expect(pill).toBeVisible({ timeout: 6_000 });
    await pill.click();

    const card = page.getByTestId("teamwork-focus-card");
    await expect(card.getByText("1. 主机运行时新建的对话希望采用哪种发布节奏？")).toBeVisible({
      timeout: 5_000,
    });
    await expect(card.getByText("暂时无法在此加载完整提问卡片")).toHaveCount(0);

    await card.getByRole("button", { name: "打开原对话" }).click();
    await expect(page.getByTestId("opened-conv")).toHaveText("host_mac:conv_host_bound_1");

    await card.getByLabel("立即灰度发布").check();
    await card.getByRole("button", { name: "提交并继续" }).click();
    await expect.poll(async () => (await readSubmits()).length).toBe(1);
    expect((await readSubmits())[0]!.frame.conversationId).toBe("conv_host_bound_1");
    expect(errors).toEqual([]);
  });

  test("renders System Dark Mode waiting surfaces with high-contrast dark colors and distinguishes online read-only Hosts from disconnected", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(`${baseUrl}?inlineQuestions=1&multiWaiting=1&readOnlyWin=1&theme=system`);

    await expect.poll(() =>
      page.evaluate(() => ({
        theme: document.documentElement.dataset.theme,
        prefersDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
      })),
    ).toEqual({ theme: "system", prefersDark: true });

    const pill = page.getByRole("button", { name: "2 个节点在等你" });
    await expect(pill).toBeVisible();
    const pillColor = await pill.evaluate(el => getComputedStyle(el).color);
    expect(pillColor).toBe("rgb(252, 211, 77)");

    await pill.click();
    const card = page.getByTestId("teamwork-focus-card");
    await expect(card).toBeVisible();

    const submit = card.getByRole("button", { name: "提交并继续" });
    await page.evaluate(() => { document.documentElement.dataset.monoAccent = "sage"; });
    await expect(submit).toHaveCSS("background-color", "rgb(220, 228, 214)");
    await submit.hover();
    await expect(submit).toHaveCSS("background-color", "rgb(203, 215, 196)");
    await expect(submit).toHaveCSS("color", "rgb(67, 81, 61)");

    const roTab = card.getByRole("tab", { name: /Windows 编译测试/ });
    await expect(roTab).toContainText("只读模式");
    await expect(roTab).not.toContainText("已断开");

    await roTab.click();
    await expect(card.locator(".teamwork-node-status")).toContainText("只读模式");
    await expect(card.locator(".teamwork-node-status")).not.toContainText("已断开");

    const notice = card.locator(".teamwork-waiting-notice.is-offline");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("当前主机为只读模式，无法提交回答。");
    const offlineNoticeColor = await notice.evaluate(el => getComputedStyle(el).color);
    expect(offlineNoticeColor).toBe("rgb(252, 211, 77)");

    // Externally resolve node 1 to verify resolved notice dark color (#6ee7b7 = rgb(110, 231, 183)).
    await card.getByRole("tab", { name: /架构方案评审/ }).click();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("teamwork-inline-external-resolve", {
          detail: { host: "mac", conversationId: "conv_arch", messageId: "msg_inline_q1" },
        }),
      );
    });
    await card.getByRole("tab", { name: /架构方案评审/ }).click();
    const resolvedNotice = card.locator(".teamwork-waiting-notice.is-resolved").first();
    await expect(resolvedNotice).toBeVisible();
    const resolvedColor = await resolvedNotice.evaluate(el => getComputedStyle(el).color);
    expect(resolvedColor).toBe("rgb(110, 231, 183)");

    expect(errors).toEqual([]);
  });

  test("a saved draft beats the question prefill and remains accessible on collapsed failure", async ({ page }) => {
    const readSubmits = await captureSubmits(page);
    await page.goto(`${baseUrl}?inlineQuestions=1&showcase=1&lang=zh&savedDraft=1`);
    await page.getByRole("button", { name: "1 个节点在等你" }).click();
    const card = page.getByTestId("teamwork-focus-card");
    const note = card.locator('textarea[name="q0_other"]');
    await expect(note).toHaveValue("saved note");
    await note.fill("my edit");
    await card.getByRole("button", { name: "先收起" }).click();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-inline-terminate-run", {
      detail: { status: "failed", nodeId: "node_mac_arch" },
    })));
    await page.getByRole("button", { name: "查看草稿" }).click({ timeout: 5000 });
    await expect(note).toHaveValue("my edit");
    await expect(card.getByRole("button", { name: "提交并继续" })).toBeDisabled();
    expect(await readSubmits()).toHaveLength(0);
  });
});
