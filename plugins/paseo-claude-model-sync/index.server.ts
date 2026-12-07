import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  claudeModelSyncSettings,
  DEFAULT_CLAUDE_MODEL_SYNC_SETTINGS,
  getStatusRpc,
  syncNowRpc,
  watchModelsSub,
  type ClaudeModelSyncSettings,
} from "./shared/contracts";
import { ClaudeModelSyncController } from "./server/syncer";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(claudeModelSyncSettings);

  async function readSettings(): Promise<ClaudeModelSyncSettings> {
    const state = await settingsHandle.read();
    return state.status === "ready" ? state.values : DEFAULT_CLAUDE_MODEL_SYNC_SETTINGS;
  }

  const controller = new ClaudeModelSyncController(readSettings);
  const unsubSettings = settingsHandle.subscribe(() => {
    void controller.onSettingsChanged();
  });

  server.handle(getStatusRpc, async () => controller.getStatus());

  server.handle(syncNowRpc, async ({ force }, { paseo }) => {
    return controller.sync(paseo, force);
  });

  server.handle(watchModelsSub, async (_input, { paseo, push, signal }) => {
    await controller.addSubscriber(paseo, push, signal);
  });

  return () => {
    unsubSettings();
    controller.dispose();
  };
}
