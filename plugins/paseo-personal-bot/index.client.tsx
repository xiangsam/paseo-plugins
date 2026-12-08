import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  DispatchCardDataSchema,
  ensureBotRpc,
  hostBridgeSub,
  PERSONAL_BOT_CARD_KIND,
  PERSONAL_BOT_COMPOSER_PILL_ID,
  PERSONAL_BOT_HUB_SCREEN_ID,
  PERSONAL_BOT_STATUS_PANEL_ID,
} from "./shared/contracts";
import { PersonalBotComposerPill } from "./client/composer-pill";
import { DispatchCard } from "./client/dispatch-card";
import { handleHostBridgeCommand } from "./client/host-bridge-runner";
import { PersonalBotHubScreen } from "./client/hub-screen";
import { PersonalBotSettingsScreen } from "./client/settings-screen";
import { PersonalBotSidebarItem } from "./client/sidebar-item";
import { messages } from "./client/translations";
import { PersonalBotStatusPanel } from "./client/workspace-panel";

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

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "personal-bot-sidebar",
      title: msg("sidebarTitle"),
      Component: PersonalBotSidebarItem,
    }),
  );

  // Paseo 0.20.2: Workspace Explorer/Pane panel with dynamic tab.setTitle, minWidth, and openScreen
  if (typeof client.addWorkspacePanel === "function") {
    cleanups.push(
      client.addWorkspacePanel({
        id: PERSONAL_BOT_STATUS_PANEL_ID,
        title: msg("panelTitle"),
        icon: "Sparkles",
        locations: ["explorer", "workspace"],
        minWidth: 340,
        Component: PersonalBotStatusPanel,
      }),
    );
  }

  // Paseo 0.20.2: Quiet, context-aware Composer Pill (renders null when idle -> 0px footprint)
  if (typeof client.addComposerPillItem === "function") {
    cleanups.push(
      client.addComposerPillItem({
        id: PERSONAL_BOT_COMPOSER_PILL_ID,
        title: msg("pillTitle"),
        Component: PersonalBotComposerPill,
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
    client.addCommandCenterItem({
      id: "personal-bot-open-panel",
      title: msg("cmdOpenPanel"),
      icon: "FolderKanban",
      keywords: ["bot", "personal", "projects", "status", "panel", "explorer"],
      context: "workspace",
      onSelect(ctx) {
        ctx.workspaceLayout.open(
          { panelId: PERSONAL_BOT_STATUS_PANEL_ID },
          { placement: { type: "explorer" } },
        );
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
