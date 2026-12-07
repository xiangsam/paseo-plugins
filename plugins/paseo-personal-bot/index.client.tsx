import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  DispatchCardDataSchema,
  ensureBotRpc,
  PERSONAL_BOT_CARD_KIND,
  PERSONAL_BOT_HUB_SCREEN_ID,
} from "./shared/contracts";
import { DispatchCard } from "./client/dispatch-card";
import { PersonalBotHubScreen } from "./client/hub-screen";
import { PersonalBotSettingsScreen } from "./client/settings-screen";
import { PersonalBotSidebarItem } from "./client/sidebar-item";
import { messages } from "./client/translations";

export default function contribute(client: PluginClientContext) {
  const msg = messages.message;
  const cleanups: Array<() => void> = [];

  cleanups.push(
    client.addScreen({
      id: PERSONAL_BOT_HUB_SCREEN_ID,
      title: msg("hubTitle"),
      Component: PersonalBotHubScreen,
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "personal-bot-sidebar",
      title: msg("sidebarTitle"),
      Component: PersonalBotSidebarItem,
    }),
  );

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
      icon: "Sparkles",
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
      icon: "Sparkles",
      Component: PersonalBotSettingsScreen,
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
