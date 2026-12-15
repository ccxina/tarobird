import { createRoot } from "react-dom/client";
import { LocalHostKeyContext } from "../../src/bot-message-hosts.js";
import type { HubConnection } from "../../src/connection.js";
import { NewBot } from "../../src/NewBot.js";
import { WorkspaceAddForm } from "../../src/WorkspacePicker.js";

const query = new URLSearchParams(location.search);
const windows = query.has("windows");
const root = createRoot(document.getElementById("root")!);
const fixture = {
  epoch: 1, dialogs: 0, browses: 0, saves: [] as unknown[],
  finish: (_path: string | null) => {}, fail: () => {}, render,
};
Object.assign(window, { pickerFixture: fixture });
window.tarobotDesktop = {
  version: 1, engine: "electron", platform: windows ? "win32" : "darwin", openSocket: async () => {}, on: () => () => {},
  async invoke<T>(command: string) {
    if (command !== "desktop_pick_workspace") throw new Error(command);
    fixture.dialogs++;
    return new Promise<string | null>((resolve, reject) => {
      fixture.finish = resolve;
      fixture.fail = () => reject(new Error("unavailable"));
    }) as Promise<T>;
  },
};

function render(host: string) {
  const connection = {
    identity: { hubPublicKey: host },
    get sessionEpoch() { return fixture.epoch; },
    state: {
      status: "online", user: { role: "owner" }, savedWorkspacesAvailable: true,
      bots: [{ id: "existing", name: "Reviewer", engine: "codex", workspacePath: windows ? "D:\\Projects\\项目 A" : "/projects/项目 A" }],
    },
    subscribe: () => () => {},
    async http(url: string, options?: RequestInit) {
      if (url.startsWith("/api/bots/catalog")) return {
        workspacePathRoot: windows ? "D:\\" : "/",
        managedPrivateWorkspaces: [{ botId: "existing", path: windows ? "D:\\private-bot" : "/private-bot" }],
        engines: [{ id: "codex", available: true, models: [{ id: "", efforts: [""] }], defaultModel: "", defaultEffort: "" }],
      };
      if (url.startsWith("/api/workspaces/browse")) {
        fixture.browses++;
        return { path: "/projects", parent: null, home: "/projects", entries: [] };
      }
      if (url === "/api/workspaces") {
        if (options?.method !== "POST") return { items: [] };
        const saved = JSON.parse(String(options.body));
        fixture.saves.push(saved);
        const workspace = { ...saved, id: "saved", createdAt: 1, lastUsedAt: 1 };
        return { items: [workspace], workspace };
      }
      throw new Error(url);
    },
  } as unknown as HubConnection;
  root.render(<LocalHostKeyContext.Provider value="local">
    {query.has("add") ? <WorkspaceAddForm connection={connection} onAdded={() => {}}/>
      : <NewBot connection={connection} close={() => root.unmount()} chat={() => {}}/>}
  </LocalHostKeyContext.Provider>);
}
render("local");
