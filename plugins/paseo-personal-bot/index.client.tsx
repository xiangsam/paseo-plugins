import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  DispatchCardDataSchema,
  ensureBotRpc,
  hostBridgeSub,
  PERSONAL_BOT_CARD_KIND,
  PERSONAL_BOT_HUB_SCREEN_ID,
} from "./shared/contracts";
import { PASEO_BUTTERFLY_ICON } from "./client/butterfly-icon";
import { DispatchCard } from "./client/dispatch-card";
import { installPersonalBotHandoffBridge } from "./client/handoff-bridge";
import { PersonalBotHandoffFooter, PersonalBotHandoffPill } from "./client/handoff-pill";
import { handleHostBridgeCommand } from "./client/host-bridge-runner";
import { PersonalBotHubScreen } from "./client/hub-screen";
import { PersonalBotSettingsScreen } from "./client/settings-screen";
import { PersonalBotSidebarItem } from "./client/sidebar-item";
import { messages } from "./client/translations";

export default function contribute(client: PluginClientContext) {
  const msg = messages.message;
  const cleanups: Array<() => void> = [];

  // Keep a live multi-host bridge open so this single Personal Bot can command all app-connected hosts.
  if (typeof client.subscribe === "function") {
    try {
      const bridgeSub = client.subscribe(hostBridgeSub, {}, (cmd) => {
        void handleHostBridgeCommand(client, cmd);
      });
      cleanups.push(() => bridgeSub.release());
    } catch {
      // Do not block sidebar/screen registration on older mobile clients
    }
  }

  cleanups.push(
    client.addScreen({
      id: PERSONAL_BOT_HUB_SCREEN_ID,
      title: msg("hubTitle"),
      Component: PersonalBotHubScreen,
    }),
  );

  cleanups.push(installPersonalBotHandoffBridge(client));

  cleanups.push(
    client.addSidebarFooterItem({
      id: "personal-bot-sidebar",
      title: msg("sidebarTitle"),
      Component: PersonalBotSidebarItem,
    }),
  );

  if (typeof client.addComposerPillItem === "function") {
    cleanups.push(
      client.addComposerPillItem({
        id: "personal-bot-handoff",
        title: msg("handoffPillTitle"),
        Component: PersonalBotHandoffPill,
      }),
    );
  }

  if (typeof client.addChatFooterItem === "function") {
    cleanups.push(
      client.addChatFooterItem({
        id: "personal-bot-handoff-footer",
        Component: PersonalBotHandoffFooter,
      }),
    );
  }

  cleanups.push(
    client.addTimelineRenderer({
      kind: PERSONAL_BOT_CARD_KIND,
      version: 1,
      schema: DispatchCardDataSchema,
      Component: DispatchCard,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "personal-bot-open-hub",
      title: msg("cmdOpenHub"),
      icon: PASEO_BUTTERFLY_ICON,
      keywords: ["bot", "personal", "alma", "workspace", "lifecycle", "commander"],
      context: "global",
      onSelect(ctx) {
        ctx.openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "personal-bot-open-chat",
      title: msg("cmdOpenChat"),
      icon: "MessageSquare",
      keywords: ["bot", "personal", "chat", "commander"],
      context: "global",
      async onSelect(ctx) {
        const res = await ctx.rpc(ensureBotRpc, {});
        if (res.ok && res.workspaceId && res.agentId) {
          ctx.openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID });
        }
      },
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "personal-bot-settings",
      title: msg("settingsTitle"),
      icon: PASEO_BUTTERFLY_ICON,
      Component: PersonalBotSettingsScreen,
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
