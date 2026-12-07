import {
  type PluginSidebarItemProps,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo } from "react";
import {
  PERSONAL_BOT_HUB_SCREEN_ID,
  personalBotSettings,
  registerAppHostsRpc,
} from "../shared/contracts";
import { messages } from "./translations";

export function PersonalBotSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(personalBotSettings);
  const hosts = useHosts();
  const registerAppHosts = useRpc(registerAppHostsRpc);

  const hostsSignature = useMemo(
    () => hosts.map((h) => `${h.serverId}:${h.label}:${h.status}`).join("|"),
    [hosts],
  );

  // Continuously publish all app-connected hosts to this commander daemon so one Bot manages all hosts.
  useEffect(() => {
    void registerAppHosts({
      hosts: hosts.map((h) => ({
        serverId: h.serverId,
        label: h.label,
        status: h.status,
      })),
    }).catch(() => undefined);
  }, [hostsSignature, registerAppHosts]);

  const label =
    settings.status === "ready" && settings.values.botName.trim()
      ? settings.values.botName.trim()
      : t("sidebarTitle");

  return (
    <SidebarRow
      icon="Sparkles"
      label={label}
      active={currentScreen?.screenId === PERSONAL_BOT_HUB_SCREEN_ID}
      onPress={() => openScreen({ screenId: PERSONAL_BOT_HUB_SCREEN_ID })}
    />
  );
}
