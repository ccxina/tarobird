import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import type { InstanceEngine } from "../../src/state/instance-config.js";
import { DEFAULT_PALETTE } from "../src/palettes.js";

test.use({ serviceWorkers: "block" });
type FixtureBot = { engine: InstanceEngine; model: string; effort: string };
async function fixture(page: Page, alpha: FixtureBot = { engine: "codex", model: "gpt-6.1-sol", effort: "high" },
  beta: FixtureBot = { engine: "claude", model: "opus", effort: "high" }) {
  const root=await mkdtemp(path.join(os.tmpdir(),"composer-model-"));
  const hub=await HubServer.start({stateDir:path.join(root,"hub"),clientDir:path.resolve("dist")});
  await hub.profile.update({name:"测试主机",revision:(await hub.profile.read()).revision});
  const gateways=[];let calls=0;
  for(const [id,engine,model,effort] of [["alpha",alpha.engine,alpha.model,alpha.effort],["beta",beta.engine,beta.model,beta.effort]] as const) {
    const stateDir=path.join(root,id),secret=randomBytes(32).toString("base64url");await mkdir(stateDir);
    await writeFile(path.join(stateDir,"config.json"),JSON.stringify({engine,model,...(effort ? {effort} : {}),locale:"zh"}));
    await writeFile(path.join(stateDir,"session.json"),"preserved-session");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)",[id,id,hashSecret(secret)]);
    gateways.push(await attachGateway({stateDir,url:hub.instanceUrl.replace("http","ws")+"/instance",secret,botId:id,engine,model,effort,runtime:createCoreServiceRuntime(),bridge:{handleAuthorizedMessage:async()=>{calls++;return{text:"unused"};}}}));
  }
  const direct=await hub.store.createConversation("owner",["alpha"],"模型快捷选择","direct");
  const other=await hub.store.createConversation("owner",["beta"],"另一个 Bot","other");
  const group=await hub.store.createConversation("owner",["alpha","beta"],"指定回复对象","group",{type:"group"});
  await page.goto(hub.url);await preparePairing(page, hub); await page.getByRole("button",{name:"配对此设备",exact:true}).click();
  await hub.auth.approve(await page.getByLabel("配对码",{exact:true}).innerText(),"local-owner");
  await page.getByLabel("配对码",{exact:true}).waitFor({state:"hidden"});await waitForClientOnline(page);
  return {root,hub,direct,other,group,gateways,calls:()=>calls,config:async(id:string)=>JSON.parse(await readFile(path.join(root,id,"config.json"),"utf8")),
    dispose:async()=>{await page.close();for(const gateway of gateways)await gateway.disconnect();await hub.close();await rm(root,{recursive:true,force:true});}};
}
const controls=(page:Page)=>page.locator(".host-workspace:not([hidden]) .composer-model-controls");

async function expectControlsBesideSend(page: Page) {
  const toolbar = page.locator(".host-workspace:not([hidden]) .composer-toolbar");
  const geometry = await toolbar.evaluate(node => {
    const group = node.querySelector(".composer-model-controls")!;
    const bounds = group.getBoundingClientRect(), send = node.querySelector(".send-button")!.getBoundingClientRect();
    return { adjacent: group.nextElementSibling?.classList.contains("send-button"),
      gap: send.left - bounds.right, centerOffset: bounds.top + bounds.height / 2 - (send.top + send.height / 2),
      fits: node.scrollWidth <= node.clientWidth };
  });
  expect(geometry.adjacent).toBe(true);
  expect(geometry.gap).toBeGreaterThanOrEqual(0);expect(geometry.gap).toBeLessThanOrEqual(14);
  expect(Math.abs(geometry.centerOffset)).toBeLessThanOrEqual(1);expect(geometry.fits).toBe(true);
}

test("desktop composer model and effort save through shared settings and retain the draft",async({page},info)=>{
  const f=await fixture(page);
  try {
    await selectConversation(page,f.direct.title);
    await page.getByLabel("消息",{exact:true}).fill("保留输入中的草稿");
    const model=controls(page).getByRole("button",{name:/^模型设置：/});
    const effort=controls(page).getByRole("button",{name:/^思考强度：/});
    await expect(model).toHaveAccessibleName(/gpt-6\.1-sol/);
    await expect(effort).toHaveAccessibleName(/high/);
    await expect(model).toHaveText("gpt-6.1-sol");await expect(effort).toHaveText("high");
    for(const theme of ["light","dark","cli"]) {
      await page.evaluate(({theme,palette})=>{document.documentElement.dataset.theme=theme==="dark"?"dark":"light";document.documentElement.dataset.palette=theme==="cli"?theme:palette;},{theme,palette:DEFAULT_PALETTE});
      await page.locator(".host-workspace:not([hidden]) .composer").screenshot({path:info.outputPath(`composer-${theme}.png`),animations:"disabled"});
      await expectControlsBesideSend(page);
    }
    for (const width of [900, 761]) {
      await page.setViewportSize({width,height:900});
      await expect(model).toBeVisible();await expect(effort).toBeVisible();
      await expectControlsBesideSend(page);
      await expect(page.getByRole("button",{name:"发送消息",exact:true})).toBeInViewport();
    }
    await page.setViewportSize({width:1360,height:900});
    await model.click();
    const modelMenu=page.getByRole("group",{name:"快捷选择模型",exact:true});
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(modelMenu).toContainText("alpha · 所有对话共用，下次任务生效");
    await modelMenu.getByRole("button",{name:/^gpt-6-luna /}).click();
    await expect(modelMenu).toHaveCount(0);
    await expect(model).toBeFocused();await expect(model).toHaveText("gpt-6-luna");await expect(effort).toHaveText("high");
    await effort.click();
    const effortMenu=page.getByRole("group",{name:"快捷选择思考强度",exact:true});
    await expect(effortMenu.getByRole("button",{name:"ultra",exact:true})).toHaveCount(0);
    await effortMenu.getByRole("button",{name:"max",exact:true}).click();
    await expect(effortMenu).toHaveCount(0);await expect(effort).toHaveText("max");
    await effort.click();
    await effortMenu.getByRole("button",{name:"low",exact:true}).click();
    await expect(effortMenu).toHaveCount(0);
    await expect(effort).toBeFocused();await expect(effort).toHaveText("low");
    await expect(page.getByLabel("消息",{exact:true})).toHaveValue("保留输入中的草稿");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna",effort:"low"});
    expect(await f.config("beta")).toMatchObject({model:"opus",effort:"high"});
    expect(await readFile(path.join(f.root,"alpha/session.json"),"utf8")).toBe("preserved-session");
    expect(f.calls()).toBe(0);expect(await f.hub.store.db.get("SELECT COUNT(*) AS count FROM messages")).toEqual({count:0});
    await page.reload();await waitForClientOnline(page);await selectConversation(page,f.direct.title);
    await expect(model).toHaveText("gpt-6-luna");await expect(effort).toHaveText("low");
    await expect(page.getByLabel("消息",{exact:true})).toHaveValue("保留输入中的草稿");
    const run=await f.hub.store.publishBotMessage("alpha",{conversationId:f.direct.id,status:"streaming",blocks:[{type:"text",text:"正在处理"}]});
    await expect(page.locator(".host-workspace:not([hidden]) .composer-stop")).toBeVisible();
    await expectControlsBesideSend(page);
    await f.hub.store.publishBotMessage("alpha",{id:run.id,conversationId:f.direct.id,status:"complete",blocks:[{type:"text",text:"处理完成"}]});
    await expect(page.locator(".host-workspace:not([hidden]) .composer-stop")).toHaveCount(0);
    await page.setViewportSize({width:390,height:844});await expect(page.locator(".composer-model-controls")).toHaveCount(0);
    await page.setViewportSize({width:1360,height:900});await selectConversation(page,f.direct.title);
    await f.gateways[0]!.disconnect();await expect(model).toBeDisabled();await expect(effort).toBeDisabled();
    await f.hub.store.db.run("INSERT INTO bot_grants(user_id,bot_id) VALUES(?,?)",["owner","beta"]);
    await f.hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
    await page.reload();await waitForClientOnline(page);await selectConversation(page,f.other.title);
    await expect(model).toBeDisabled();await expect(effort).toBeDisabled();await expect(model).toHaveAttribute("title","仅拥有者可修改 Bot 设置");
  }finally{await f.dispose();}
});

test("group controls target the chosen Bot and ADHD omits composer model controls",async({page},info)=>{
  const f=await fixture(page);
  try {
    await selectConversation(page,f.group.title);await expect(controls(page)).toHaveCount(0);
    const recipients=page.locator(".host-workspace:not([hidden]) .composer-recipients");
    await recipients.click();await page.getByRole("group",{name:"回复的 Bot",exact:true}).getByRole("checkbox",{name:"beta",exact:true}).click();await recipients.click();
    await expect(controls(page).getByRole("button",{name:/^模型设置：/})).toHaveText("opus");
    await page.getByLabel("消息", { exact: true }).fill("@alpha，请看这里");
    await expect(controls(page).getByRole("button", { name: /^模型设置：/ })).toHaveText("gpt-6.1-sol");
    await page.getByLabel("消息", { exact: true }).fill("");
    await expect(controls(page).getByRole("button", { name: /^模型设置：/ })).toHaveText("opus");
    await controls(page).getByRole("button",{name:/^思考强度：/}).click();
    const menu=page.getByRole("group",{name:"快捷选择思考强度",exact:true});await expect(menu).toContainText("beta · 所有对话共用，下次任务生效");
    await menu.getByRole("button",{name:"max",exact:true}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({effort:"high"});expect(await f.config("beta")).toMatchObject({effort:"max"});
    await recipients.click();await page.getByRole("group",{name:"回复的 Bot",exact:true}).getByRole("checkbox",{name:"alpha",exact:true}).click();await recipients.click();
    await expect(controls(page)).toHaveCount(0);
    const panes=[f.direct,f.other];
    for(let i=0;i<4;i++)panes.push(await f.hub.store.createConversation("owner",["alpha"],`布局窗口 ${i+1}`,`layout-${i}`));
    await page.reload();await waitForClientOnline(page);
    await page.getByRole("button",{name:"打开 ADHD 模式",exact:true}).click();
    for(const chat of panes)await page.getByRole("checkbox",{name:`加入面板：测试主机 · ${chat.title}`,exact:true}).check();
    await page.getByLabel("ADHD 每行窗口数").selectOption("6");
    const first=page.locator(`.adhd-card[data-pane-conversation="${f.direct.id}"]`),second=page.locator(`.adhd-card[data-pane-conversation="${f.other.id}"]`);
    await first.locator(".composer textarea").fill("窗口自己的草稿");
    await expect(page.locator(".adhd-card")).toHaveCount(6);
    expect((await first.boundingBox())!.width).toBeLessThanOrEqual(310);
    expect(await page.locator(".adhd-grid").evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(" ").length)).toBe(6);
    for(const card of [first,second]) {
      await expect(card.locator(".composer-model-controls")).toHaveCount(0);
      await expect(card.locator(".send-button")).toBeInViewport();
      expect(await card.locator(".composer").evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    }
    await expect(page.locator(".adhd-card .composer-model-controls")).toHaveCount(0);
    await expect(first.locator(".composer textarea")).toHaveValue("窗口自己的草稿");
    await first.locator(".composer").screenshot({path:info.outputPath("adhd-composer.png"),animations:"disabled"});
    await page.getByRole("button",{name:"返回聊天",exact:true}).click();
    await selectConversation(page,f.direct.title);
    await expect(controls(page).getByRole("button",{name:/^模型设置：/})).toHaveText("gpt-6.1-sol");
    await expectControlsBesideSend(page);
    await expect(page.getByLabel("消息",{exact:true})).toHaveValue("窗口自己的草稿");
    expect(f.calls()).toBe(0);
  }finally{await f.dispose();}
});


test("quick menus clamp to small windows, support keyboard and reset incompatible effort atomically", async ({page}, info) => {
  const f=await fixture(page, {engine:"codex",model:"gpt-6-astra",effort:"ultra"});
  try {
    await selectConversation(page,f.direct.title);
    await page.setViewportSize({width:900,height:500});
    const model=controls(page).getByRole("button",{name:/^模型设置：/});
    const effort=controls(page).getByRole("button",{name:/^思考强度：/});
    await model.click();
    const menu=page.getByRole("group",{name:"快捷选择模型",exact:true});
    await expect(menu.getByRole("button",{name:/^gpt-6-astra /})).toBeFocused();
    const bounds=await menu.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(8);expect(bounds!.y).toBeGreaterThanOrEqual(8);
    expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(892);expect(bounds!.y+bounds!.height).toBeLessThanOrEqual(492);
    await page.keyboard.press("Escape");await expect(menu).toHaveCount(0);await expect(model).toBeFocused();
    await model.click();
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();
    await expect(menu).toHaveCount(0);await expect(model).toHaveText("gpt-6-luna");await expect(effort).toHaveText("跟随默认");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna"});expect((await f.config("alpha")).effort).toBeUndefined();
    await effort.click();
    const levels=page.getByRole("group",{name:"快捷选择思考强度",exact:true});
    await expect(levels.getByRole("button")).toHaveText(["跟随默认","low","medium","high","xhigh","max"]);
    await page.keyboard.press("End");await expect(levels.getByRole("button",{name:"max",exact:true})).toBeFocused();
    await page.keyboard.press("Enter");await expect(levels).toHaveCount(0);await expect(effort).toHaveText("max");
    await page.setViewportSize({width:1200,height:820});
    for (const theme of ["light","dark","cli"]) {
      await page.evaluate(({theme,palette})=>{document.documentElement.dataset.theme=theme==="dark"?"dark":"light";document.documentElement.dataset.palette=theme==="cli"?theme:palette;},{theme,palette:DEFAULT_PALETTE});
      await effort.click();await expect(levels.getByRole("button",{name:"max",exact:true})).toBeFocused();
      await page.screenshot({path:info.outputPath(`quick-effort-${theme}.png`),animations:"disabled"});
      await page.keyboard.press("Escape");
    }
    await page.evaluate(({palette})=>{document.documentElement.dataset.theme="light";document.documentElement.dataset.palette=palette;},{palette:DEFAULT_PALETTE});
    await model.click();await expect(menu.getByRole("button",{name:/^gpt-6-luna /})).toBeFocused();
    await page.screenshot({path:info.outputPath("quick-model-light.png"),animations:"disabled"});
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna",effort:"max"});
  } finally {await f.dispose();}
});

test("quick settings hold saves, block uncertain retries, and reread revision conflicts", async ({page}) => {
  const f=await fixture(page);
  try {
    await selectConversation(page,f.direct.title);
    const model=controls(page).getByRole("button",{name:/^模型设置：/}), effort=controls(page).getByRole("button",{name:/^思考强度：/});
    const menu=page.getByRole("group",{name:"快捷选择模型",exact:true});
    let writes=0, release: (()=>void)|undefined;
    const held=new Promise<void>(resolve=>{release=resolve;});
    await page.route("**/api/bots/alpha/model",async route=>{
      if(route.request().method()==="PUT") {writes++;await held;await route.abort("failed");} else await route.continue();
    });
    await model.click();await menu.getByRole("button",{name:/^gpt-6-luna /}).click();
    await expect(menu.getByRole("status")).toHaveText("保存中…");await expect(effort).toBeDisabled();
    await page.keyboard.press("Escape");await expect(menu).toBeVisible();
    release!();await expect(menu.getByRole("alert")).toContainText("未能确认设置结果");expect(writes).toBe(1);
    await expect(menu.getByRole("button",{name:/^gpt-6-sol /})).toBeDisabled();await expect(model).toHaveText("gpt-6.1-sol");
    await page.unroute("**/api/bots/alpha/model");
    await menu.getByRole("button",{name:"重新读取",exact:true}).click();await expect(menu.getByRole("button",{name:/^gpt-6-sol /})).toBeEnabled();
    await writeFile(path.join(f.root,"alpha/config.json"),JSON.stringify({...await f.config("alpha"),effort:"low"}));
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();await expect(menu.getByRole("alert")).toContainText("其他设备或本机已修改设置");
    await menu.getByRole("button",{name:"重新读取",exact:true}).click();
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna",effort:"low"});
    await model.click();await selectConversation(page,f.other.title);await expect(menu).toHaveCount(0);
    await expect(model).toHaveText("opus");expect(f.calls()).toBe(0);
  } finally {await f.dispose();}
});

test("Codex composer accepts a built-in model on the first frame while the first GET is held", async ({page}) => {
  const held = Promise.withResolvers<void>();
  let reads = 0, inactiveReads = 0, revision: string | undefined;
  const writes: { revision: string; model: string; effort: string }[] = [];
  await page.route("**/api/bots/alpha/model", async route => {
    if (route.request().method() === "PUT") {
      writes.push(route.request().postDataJSON());
      return route.continue();
    }
    reads++;
    await held.promise;
    const response = await route.fetch();
    revision = (await response.json()).revision;
    await route.fulfill({ response });
  });
  await page.route("**/api/bots/beta/model", async route => { inactiveReads++; await route.continue(); });
  const f = await fixture(page, undefined, { engine: "codex", model: "gpt-6-sol", effort: "high" });
  try {
    await selectConversation(page, f.direct.title);
    await expect.poll(() => reads).toBe(1);
    const model = controls(page).locator(".composer-model-trigger"), menu = page.locator(".composer-settings-menu");
    const receipt = controls(page).getByRole("status");
    const alternative = await model.evaluateHandle(node => ({
      onFirstFrame: new Promise<boolean>(resolve => node.addEventListener("click", () => {
        requestAnimationFrame(() => resolve([...document.querySelectorAll<HTMLButtonElement>(
          ".composer-settings-menu button:not(:disabled)"
        )].some(button => button.textContent?.trim() === "gpt-6-luna" && button.getClientRects().length > 0)));
      }, {once:true})),
    }));
    await model.click();
    expect(await alternative.evaluate(state => state.onFirstFrame)).toBe(true);
    await menu.getByRole("button", {name:"gpt-6-luna", exact:true}).click();
    await expect(menu.getByRole("status")).toHaveText("正在向主机核对 gpt-6-luna…");
    await expect(receipt).toHaveText("");
    expect(writes).toHaveLength(0);
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6.1-sol", effort:"high"});

    // A change before the held read reaches the Host is preserved by resolving
    // the intended model against the fresh revision and effort.
    await writeFile(path.join(f.root, "alpha/config.json"), JSON.stringify({ ...await f.config("alpha"), effort:"xhigh" }));
    held.resolve();
    await expect(receipt).toContainText("已切换为 gpt-6-luna · xhigh");
    await expect(menu).toHaveCount(0);
    await expect(model).toHaveText("gpt-6-luna");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna", effort:"xhigh"});
    expect(writes).toEqual([{revision, model:"gpt-6-luna", effort:"xhigh"}]);
    expect({reads, inactiveReads}).toEqual({reads:1, inactiveReads:0});
  } finally {
    held.resolve();
    await f.dispose();
  }
});

test("Codex composer surfaces a held choice missing from the Host catalog", async ({page}) => {
  const held = Promise.withResolvers<void>();
  let writes = 0;
  await page.route("**/api/bots/alpha/model", async route => {
    if (route.request().method() === "PUT") { writes++; return route.continue(); }
    await held.promise;
    const response = await route.fetch();
    const settings = await response.json();
    settings.choices = settings.choices.filter((option: {id: string}) => option.id !== "gpt-6-luna");
    await route.fulfill({ response, json: settings });
  });
  const f = await fixture(page);
  try {
    await selectConversation(page, f.direct.title);
    const model = controls(page).locator(".composer-model-trigger"), menu = page.locator(".composer-settings-menu");
    await model.click();
    await menu.getByRole("button", {name:"gpt-6-luna", exact:true}).click();
    await expect(menu.getByRole("status")).toHaveText("正在向主机核对 gpt-6-luna…");
    held.resolve();
    await expect(menu.getByRole("alert")).toContainText("主机目录未提供 gpt-6-luna");
    await expect(model).toHaveText("gpt-6.1-sol");
    expect(writes).toBe(0);
    await menu.getByRole("button", {name:"重新读取", exact:true}).click();
    await expect(menu.getByRole("button", {name:/^gpt-6-sol /})).toBeEnabled();
    await expect(menu.getByRole("button", {name:/^gpt-6-luna(?: |$)/})).toHaveCount(0);
    expect(writes).toBe(0);
  } finally {
    held.resolve();
    await f.dispose();
  }
});

async function ageComposerSnapshot(page: Page) {
  // Age the browser snapshot by ten seconds while keeping the Host on real time.
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 10_000;
  });
}

test("Codex composer reuses choices while a background read updates the catalog", async ({page}) => {
  const first = Promise.withResolvers<void>(), refresh = Promise.withResolvers<void>(), failure = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/bots/alpha/model", async route => {
    if (++reads === 1) await first.promise;
    else if (reads === 2) {
      const response = await route.fetch();
      await refresh.promise;
      const settings = await response.json();
      settings.choices.push({ id: "fixture-added-model", efforts: ["", "high"] });
      await route.fulfill({ response, json: settings });
      return;
    } else if (reads === 3) {
      await failure.promise;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  const f = await fixture(page);
  try {
    await selectConversation(page, f.direct.title);
    const model = controls(page).locator(".composer-model-trigger"), effort = controls(page).locator(".composer-effort-trigger");
    const menu = page.locator(".composer-settings-menu");
    await expect.poll(() => reads).toBe(1);
    await expect(menu).toHaveCount(0);
    await model.click();
    await expect(menu.getByRole("button", {name:"gpt-6-luna", exact:true})).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await model.click();
    await effort.click();
    await expect(menu.getByRole("status")).toHaveText("正在读取…");
    expect(reads).toBe(1);

    first.resolve();
    await expect(menu.getByRole("button", {name:"high", exact:true})).toBeFocused();
    await page.keyboard.press("Escape");
    await model.click();
    await expect(menu.getByRole("button", {name:/^gpt-6\.1-sol /})).toBeFocused();
    await effort.click();
    await expect(menu.getByRole("button", {name:"high", exact:true})).toBeEnabled();
    expect(reads).toBe(1);

    await page.keyboard.press("Escape");
    await ageComposerSnapshot(page);
    await model.click();
    await expect.poll(() => reads).toBe(2);
    const previous = menu.getByRole("button", {name:/^gpt-6\.1-sol /});
    await expect(previous).toBeFocused();
    await expect(previous).toBeEnabled();
    await expect(menu.getByText("正在读取…")).toHaveCount(0);
    await page.keyboard.press("End");
    const focusedText = await menu.locator("button:focus").evaluate(button => button.textContent ?? "");
    refresh.resolve();
    const added = menu.getByRole("button", {name:/^fixture-added-model /});
    await expect(added).toBeEnabled();
    await expect(menu.locator("button:focus")).toHaveText(focusedText);
    expect(reads).toBe(2);

    await page.keyboard.press("Escape");
    await ageComposerSnapshot(page);
    await model.click();
    await expect.poll(() => reads).toBe(3);
    await expect(added).toBeEnabled();
    failure.resolve();
    await expect(menu.getByRole("alert")).toBeVisible();
    await expect(added).toBeDisabled();
    await menu.getByRole("button", {name:"重新读取", exact:true}).click();
    await expect(previous).toBeEnabled();
    await expect(added).toHaveCount(0);
    expect(reads).toBe(4);
  } finally {
    first.resolve();
    refresh.resolve();
    failure.resolve();
    await f.dispose();
  }
});

test("Codex composer rejects a delayed snapshot after a Bot update and rereads after reconnect", async ({page}) => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/bots/alpha/model", async route => {
    const response = await route.fetch();
    const read = ++reads;
    if (read === 2) await first.promise;
    if (read === 3) await second.promise;
    await route.fulfill({ response });
  });
  const f = await fixture(page);
  try {
    await selectConversation(page, f.direct.title);
    const model = controls(page).locator(".composer-model-trigger"), effort = controls(page).locator(".composer-effort-trigger");
    const menu = page.locator(".composer-settings-menu");
    await model.click();
    const previous = menu.getByRole("button", {name:/^gpt-6\.1-sol /});
    await expect(previous).toBeEnabled();
    await page.keyboard.press("Escape");
    await ageComposerSnapshot(page);
    await model.click();
    await expect.poll(() => reads).toBe(2);
    await expect(previous).toBeEnabled();
    const external = { model: "gpt-6-sol", effort: "xhigh" };
    await writeFile(path.join(f.root, "alpha/config.json"), JSON.stringify({ ...await f.config("alpha"), ...external }));
    await f.hub.store.botStatus("alpha", external);
    await f.hub["broadcastBotStatus"]("alpha");
    await expect(model).toHaveText(external.model);
    await expect(effort).toHaveText(external.effort);
    await expect(menu.locator("button[aria-pressed]:enabled")).toHaveCount(0);
    first.resolve();
    await expect.poll(() => reads).toBe(3);
    await expect(menu.locator("button[aria-pressed]:enabled")).toHaveCount(0);
    second.resolve();
    await expect(menu.getByRole("button", {name:/^gpt-6-sol /})).toHaveAttribute("aria-pressed", "true");

    const reconnect = async () => {
      const connecting = page.waitForEvent("websocket", {predicate: socket => socket.url().endsWith("/ws"), timeout:15_000});
      for (const client of f.hub["clients"]) client.ws.close(1012);
      await connecting;
      await waitForClientOnline(page);
    };
    await page.keyboard.press("Escape");
    await reconnect();
    await expect(model).toBeEnabled({timeout:15_000});
    await effort.click();
    await expect(menu.getByRole("button", {name:"xhigh", exact:true})).toHaveAttribute("aria-pressed", "true");
    expect(reads).toBe(4);

    await f.hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
    await reconnect();
    await expect(menu).toHaveCount(0, {timeout:15_000});
    await expect(controls(page).locator("button:enabled")).toHaveCount(0);
    expect(reads).toBe(4);
  } finally {
    first.resolve();
    second.resolve();
    await f.dispose();
  }
});

test("Codex composer can save before a background read returns", async ({page}) => {
  const refresh = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  let reads = 0, writes = 0;
  await page.route("**/api/bots/alpha/model", async route => {
    if (route.request().method() === "PUT") {
      writes++;
      return route.continue();
    }
    const response = await route.fetch();
    if (++reads !== 2) return route.fulfill({ response });
    await refresh.promise;
    // The client may already have cancelled this read to submit the write.
    await route.fulfill({ response }).catch(() => undefined);
    released.resolve();
  });
  const f = await fixture(page);
  try {
    await selectConversation(page, f.direct.title);
    const model = controls(page).locator(".composer-model-trigger"), menu = page.locator(".composer-settings-menu");
    await model.click();
    const luna = menu.getByRole("button", {name:/^gpt-6-luna /});
    await expect(luna).toBeEnabled();
    await page.keyboard.press("Escape");
    await ageComposerSnapshot(page);
    await model.click();
    await expect.poll(() => reads).toBe(2);
    await luna.click();
    await expect(menu).toHaveCount(0);
    await expect(model).toHaveText("gpt-6-luna");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna", effort:"high"});
    refresh.resolve();
    await released.promise;
    await model.click();
    await expect(luna).toHaveAttribute("aria-pressed", "true");
    expect({ reads, writes }).toEqual({reads:2, writes:1});
  } finally {
    refresh.resolve();
    await f.dispose();
  }
});

test("Codex composer keeps an unconfirmed save blocked until explicit readback", async ({page}) => {
  const f = await fixture(page);
  const hold = Promise.withResolvers<void>();
  let writes = 0;
  try {
    await selectConversation(page, f.direct.title);
    await page.route("**/api/bots/alpha/model", async route => {
      if (route.request().method() !== "PUT") return route.continue();
      writes++;
      const response = await route.fetch();
      await hold.promise;
      await route.fulfill({ response }).catch(() => undefined);
    });
    const model = controls(page).locator(".composer-model-trigger"), effort = controls(page).locator(".composer-effort-trigger");
    const menu = page.locator(".composer-settings-menu");
    await model.click();
    await menu.getByRole("button", {name:/^gpt-6-luna /}).click();
    await expect(menu.getByRole("status")).toHaveText("保存中…");
    await expect.poll(() => f.config("alpha")).toMatchObject({model:"gpt-6-luna"});
    await expect(menu.getByRole("alert")).toContainText("未能确认设置结果", {timeout:25_000});
    await page.keyboard.press("Escape");
    await effort.click();
    await expect(menu.getByRole("alert")).toContainText("未能确认设置结果");
    await expect(menu.getByRole("button", {name:"high", exact:true})).toBeDisabled();
    await menu.getByRole("button", {name:"重新读取", exact:true}).click();
    await expect(menu.getByRole("button", {name:"high", exact:true})).toBeEnabled();
    await expect(model).toHaveText("gpt-6-luna");
    expect(writes).toBe(1);
  } finally {
    hold.resolve();
    await f.dispose();
  }
});

test("Codex composer scopes warm choices to the selected Bot and paired Host", async ({page}) => {
  const f = await fixture(page);
  const remote = await HubServer.start({ stateDir: path.join(f.root, "remote"), origins: [f.hub.url] });
  let gateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
  const hold = Promise.withResolvers<void>();
  try {
    const stateDir = path.join(f.root, "remote-bot"), secret = randomBytes(32).toString("base64url");
    const defaults = { engine: "codex", model: "gpt-6-luna", effort: "medium" } as const;
    await remote.profile.update({ name: "另一台测试主机", revision: (await remote.profile.read()).revision });
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify(defaults));
    await remote.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','远端 Bot',?)", [hashSecret(secret)]);
    await remote.store.createConversation("owner", ["alpha"], "远端模型", "direct");
    gateway = await attachGateway({ ...defaults, stateDir, url: remote.instanceUrl.replace("http", "ws") + "/instance",
      secret, botId: "alpha", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async () => ({text:"unused"}) } });
    const model = controls(page).locator(".composer-model-trigger"), menu = page.locator(".composer-settings-menu");
    await page.route(`${f.hub.url}/api/bots/alpha/model`, async route => {
      const response = await route.fetch();
      const settings = await response.json();
      settings.choices.push({id:"fixture-account-only", efforts:["", "high"]});
      await route.fulfill({response, json:settings});
    });
    await selectConversation(page, f.direct.title);
    await model.click();
    await expect(menu.getByRole("button", {name:/^gpt-6\.1-sol /})).toHaveAttribute("aria-pressed", "true");
    await expect(menu.getByRole("button", {name:/^fixture-account-only /})).toBeEnabled();
    await selectConversation(page, f.other.title);
    await expect(menu).toHaveCount(0);
    await model.click();
    await expect(menu.locator(".desktop-menu-heading")).toContainText("claude");
    await page.keyboard.press("Escape");

    let reads = 0;
    await page.route(`${remote.url}/api/bots/alpha/model`, async route => {
      reads++;
      await hold.promise;
      await route.continue();
    });
    const add = page.locator(".host-workspace:not([hidden])").getByRole("button", {name:"连接另一台主机", exact:true});
    await clickAppAction(page, "连接另一台主机", add);
    await page.getByLabel("主机名称", {exact:true}).fill("另一台测试主机");
    await page.getByLabel("Hub 地址", {exact:true}).fill(remote.url);
    await preparePairing(page, remote);
    await page.getByRole("button", { name:"配对此设备", exact:true }).click();
    await remote.auth.approve(await page.getByLabel("配对码", {exact:true}).innerText(), "local-owner");
    await page.getByLabel("配对码", {exact:true}).waitFor({state:"hidden"});
    await waitForClientOnline(page);

    await expect(page.getByRole("heading", {name:"远端模型", exact:true, level:1})).toBeVisible();
    await expect(model).toHaveText(defaults.model);
    await model.click();
    await expect(menu.getByRole("button", {name:"gpt-6-sol", exact:true})).toBeEnabled();
    await expect(menu.getByRole("button", {name:"gpt-6-luna", exact:true})).toHaveAttribute("aria-pressed", "true");
    await expect(menu.getByRole("button", {name:/^fixture-account-only /})).toHaveCount(0);
    hold.resolve();
    await expect(menu.getByRole("button", {name:/^gpt-6-luna /})).toHaveAttribute("aria-pressed", "true");
    expect(reads).toBe(1);
  } finally {
    hold.resolve();
    await gateway?.disconnect();
    await remote.close();
    await f.dispose();
  }
});

for (const spec of [
  {engine:"claude",model:"claude-opus-5-5[1m]",effort:"xhigh",levels:["跟随默认","low","medium","high","xhigh","max"]},
  {engine:"kimi",model:"kimi-for-coding",effort:"high",levels:["跟随默认","low","high","max"]},
  {engine:"deepseek",model:"fixture/deepseek-v4-pro",effort:"high",levels:["跟随默认","关闭推理（off）","low","medium","high"]},
  {engine:"antigravity",model:"gemini-3.8-flash-high",effort:"",levels:["low","medium","high"]},
] as const) test(`quick effort uses ${spec.engine} model capabilities`,async({page})=>{
  const previous=process.env.ANTIGRAVITY_EXECUTABLE;
  if(spec.engine==="antigravity")process.env.ANTIGRAVITY_EXECUTABLE=path.resolve("../tests/fixtures/agy-models.mjs");
  const f=await fixture(page,spec);
  const deepSeekKeys = ["TAROBOT_MODEL_DISCOVERY", "DSH_EXECUTABLE", "DSH_HOME", "DSH_FIXTURE_CATALOG"] as const;
  const previousDeepSeek = deepSeekKeys.map(key => process.env[key]);
  try {
    if (spec.engine === "deepseek") {
      // Exercise native-shaped discovery through the real Gateway. The fixture
      // accepts only session/modelCatalog, so no model turn can be submitted.
      process.env.TAROBOT_MODEL_DISCOVERY = "1";
      process.env.DSH_EXECUTABLE = path.resolve("../tests/fixtures/deepseek-models.mjs");
      process.env.DSH_HOME = path.join(f.root, "dsh");
      process.env.DSH_FIXTURE_CATALOG = path.join(f.root, "catalog.json");
      await mkdir(process.env.DSH_HOME); await mkdir(path.join(f.root, "alpha", "workspace"));
      await writeFile(process.env.DSH_FIXTURE_CATALOG, JSON.stringify({ default: { provider: "fixture", model: "deepseek-v4-pro", reasoningEffort: "high" }, groups: [{ id: "fixture", models: [{ id: "deepseek-v4-pro", name: "DeepSeek fixture", reasoning: { efforts: ["off", "low", "medium", "high"].map(id => ({ id })) } }] }], routableProviders: ["fixture"], failures: [] }));
    }
    await selectConversation(page,f.direct.title);
    const effort=controls(page).getByRole("button",{name:/^思考强度：/});await effort.click();
    const menu=page.getByRole("group",{name:"快捷选择思考强度",exact:true});
    await expect(menu.getByRole("button")).toHaveText([...spec.levels]);
    // Merely opening the preset does not turn its implicit effort into an override.
    expect((await f.config("alpha")).model).toBe(spec.model);expect((await f.config("alpha")).effort).toBe(spec.effort || undefined);
    await menu.getByRole("button",{name:"low",exact:true}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({model:spec.engine==="antigravity"?"gemini-3.8-flash-low":spec.model,effort:"low"});
    await effort.click();await expect(menu.getByRole("button",{name:"low",exact:true})).toHaveAttribute("aria-pressed","true");
    await page.keyboard.press("Escape");
    if(spec.engine==="antigravity") {
      await controls(page).getByRole("button",{name:/^模型设置：/}).click();
      await page.getByRole("group",{name:"快捷选择模型",exact:true}).getByRole("button",{name:/^GPT-OSS 120B /}).click();
      await expect(controls(page).getByRole("button",{name:/^模型设置：/})).toHaveText("gpt-oss-120b-medium");
      await effort.click();await expect(menu.getByRole("button")).toHaveText(["medium"]);
      expect(await f.config("alpha")).toMatchObject({model:"gpt-oss-120b-medium",effort:"medium"});
    }
    expect(f.calls()).toBe(0);expect(await readFile(path.join(f.root,"alpha/session.json"),"utf8")).toBe("preserved-session");
  } finally {await f.dispose();if(previous===undefined)delete process.env.ANTIGRAVITY_EXECUTABLE;else process.env.ANTIGRAVITY_EXECUTABLE=previous;deepSeekKeys.forEach((key, index) => { const value = previousDeepSeek[index]; if (value === undefined) delete process.env[key]; else process.env[key] = value; });}
});
