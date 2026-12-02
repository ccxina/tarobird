import { Suspense, createContext, lazy, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Conversation } from "../../src/client-protocol/index.js";
import { AvatarProvider } from "./Avatar.js";
import { BotReferences } from "./BotReferences.js";
import { useConversationBulk } from "./ConversationBulkSelection.js";
import { RuntimeHostContext } from "./RuntimeHost.js";
import { botLabels } from "./bot-references.js";
import type { Bot, HubConnection } from "./connection.js";
import {
  findSidebarBotSettingsReturnTarget,
  resolveSidebarBotSettingsTargets,
  type HostedSidebarBotSettingsRequest,
} from "./conversation-bot-settings.js";
import { useLocale } from "./i18n.js";

const BotSettings = lazy(() => import("./BotSettings.js").then(module => ({ default: module.BotSettings })));

export type SidebarBotSettingsHost = {
  id: string;
  name: string;
  connection: HubConnection;
  conversations: Conversation[];
  bots: Bot[];
};

type SidebarBotSettingsController = {
  open: (request: HostedSidebarBotSettingsRequest, trigger: HTMLElement | null) => void;
};

const SidebarBotSettingsContext = createContext<SidebarBotSettingsController | null>(null);

export const useSidebarBotSettings = () => useContext(SidebarBotSettingsContext);

/** Hosts sidebar-invoked Bot Settings above individual sidebar slices (flat rows,
 * custom folders, host sections, and GlobalPinSection) so live row migrations
 * such as remote global pin/unpin or folder moves preserve open dialogs and
 * return focus to the moved row on the invoking Host. */
export function SidebarBotSettingsProvider({
  hosts,
  visible,
  scope,
  className = "host-directory",
  children,
}: {
  hosts: SidebarBotSettingsHost[];
  visible: boolean;
  scope: string;
  className?: string;
  children: ReactNode;
}) {
  useLocale();
  const bulk = useConversationBulk();
  const containerRef = useRef<HTMLDivElement>(null);
  const [request, setRequest] = useState<HostedSidebarBotSettingsRequest>();
  const originRef = useRef<HostedSidebarBotSettingsRequest | undefined>(undefined);
  const triggerRef = useRef<HTMLElement | null>(null);
  if (request) originRef.current = request;

  const targetHost = request
    ? hosts.find(host => host.id === request.hostId && (!request.connection || host.connection === request.connection))
    : undefined;
  const targets = useMemo(() => {
    if (!request || !targetHost) return [];
    const botsById = new Map(targetHost.bots.map(bot => [bot.id, bot]));
    const conversationsById = new Map(targetHost.conversations.map(c => [c.id, c]));
    const labels = botLabels(targetHost.bots);
    return resolveSidebarBotSettingsTargets(request, conversationsById, botsById, labels);
  }, [request, targetHost]);

  useEffect(() => {
    setRequest(undefined);
  }, [visible, scope, bulk?.active]);

  useEffect(() => {
    if (request && (!targetHost || !targets.length)) setRequest(undefined);
  }, [request, targetHost, targets.length]);

  const open = useCallback((next: HostedSidebarBotSettingsRequest, trigger: HTMLElement | null) => {
    originRef.current = next;
    triggerRef.current = trigger;
    setRequest(next);
  }, []);

  const controller = useMemo<SidebarBotSettingsController>(() => ({ open }), [open]);

  const returnFocus = useMemo(() => ({
    get current() {
      return findSidebarBotSettingsReturnTarget(containerRef.current, originRef.current, triggerRef.current);
    },
  }), []);

  return (
    <SidebarBotSettingsContext.Provider value={controller}>
      <div ref={containerRef} className={className}>
        {children}
      </div>
      {visible && !bulk?.active && request && targetHost && targets[0] && createPortal(
        <RuntimeHostContext.Provider value={targetHost.name}>
          <AvatarProvider connection={targetHost.connection} conversations={targetHost.conversations} directory={targetHost.bots}>
            <BotReferences bots={targetHost.bots}>
              <Suspense fallback={null}>
                <BotSettings
                  key={`${request.hostId ?? ""}:${request.kind}:${request.id}`}
                  connection={targetHost.connection}
                  bot={targets[0]}
                  name={targets[0].name}
                  choices={targets}
                  close={() => setRequest(undefined)}
                  returnFocus={returnFocus}
                />
              </Suspense>
            </BotReferences>
          </AvatarProvider>
        </RuntimeHostContext.Provider>,
        document.body,
      )}
    </SidebarBotSettingsContext.Provider>
  );
}
