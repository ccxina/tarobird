import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { HubServer } from "../../../src/hub/server.js";
import { hashSecret } from "../../../src/hub/auth.js";
import { attachGateway } from "../../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../../src/core/runtime.js";
import type { InstanceEngine } from "../../../src/state/instance-config.js";
import { preparePairing } from "./pairing-invite.js";
import { waitForClientOnline } from "./mobile.js";

export async function composerModelFixture(page: Page, alpha: { engine: InstanceEngine; model: string; effort: string } = { engine: "codex", model: "gpt-6.1-sol", effort: "high" }) {
  const root=await mkdtemp(path.join(os.tmpdir(),"composer-model-"));
  const codexHome = path.join(root, "codex"), envKeys = ["CODEX_HOME", "CODEX_EXECUTABLE", "CLAUDE_EXECUTABLE", "TAROBOT_MODEL_DISCOVERY"] as const;
  const previous = envKeys.map(key => process.env[key]);
  await mkdir(codexHome);
  process.env.CODEX_HOME = codexHome;
  process.env.CODEX_EXECUTABLE = path.resolve("../tests/fixtures/codex-picker-probe.mjs");
  process.env.CLAUDE_EXECUTABLE = path.join(root, "missing-claude");
  process.env.TAROBOT_MODEL_DISCOVERY = "1";
  const setAccount = async (id: string) => writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: id }), {mode:0o600});
  await setAccount("alpha");
  // The speed control independently reads CLI capabilities from the temporary directory.
  // Count native picker calls from every Bot workspace on the paired fixture Hosts.
  const prefix = await realpath(root) + path.sep;
  const probes = async () => (await readFile(path.join(codexHome, "probe-cwds"), "utf8").catch(() => ""))
    .trim().split("\n").filter(line => line && String(JSON.parse(line)).startsWith(prefix)).length;
  const hub=await HubServer.start({stateDir:path.join(root,"hub"),clientDir:path.resolve("dist")});
  await hub.profile.update({name:"测试主机",revision:(await hub.profile.read()).revision});
  const gateways=[];let calls=0;
  for(const [id,engine,model,effort] of [["alpha",alpha.engine,alpha.model,alpha.effort],["beta","claude","opus","high"]] as const) {
    const stateDir=path.join(root,id),secret=randomBytes(32).toString("base64url");await mkdir(path.join(stateDir,"workspace"),{recursive:true});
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
  return {root,codexHome,setAccount,probes,hub,direct,other,group,gateways,calls:()=>calls,config:async(id:string)=>JSON.parse(await readFile(path.join(root,id,"config.json"),"utf8")),
    dispose:async()=>{await page.close();for(const gateway of gateways)await gateway.disconnect();await hub.close(); for (const [index, key] of envKeys.entries()) {
      if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index];
    } await rm(root,{recursive:true,force:true});}};
}
