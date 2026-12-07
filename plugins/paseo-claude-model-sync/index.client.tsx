import type { PluginClientContext } from "@getpaseo/plugin/client";
import { syncNowRpc, watchModelsSub } from "./shared/contracts";
import { ClaudeModelSyncSettingsScreen } from "./client/settings-screen";
import { messages } from "./client/translations";

export default function contribute(client: PluginClientContext) {
  const msg = messages.message;
  const cleanups: Array<() => void> = [];

  // Keep a live watcher subscription open on this host; Paseo auto-resubscribes on reconnect.
  const watcherSub = client.subscribe(watchModelsSub, {}, () => {});
  cleanups.push(() => watcherSub.release());

  cleanups.push(
    client.addSettingsScreen({
      id: "claude-model-sync-settings",
      title: msg("settingsTitle"),
      icon: "RefreshCw",
      Component: ClaudeModelSyncSettingsScreen,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "claude-model-sync-now",
      title: msg("cmdSyncNow"),
      icon: "RefreshCw",
      keywords: ["claude", "model", "modelpicker", "magpie", "sync", "settings"],
      context: "global",
      async onSelect(ctx) {
        await ctx.rpc(syncNowRpc, { force: true });
      },
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
