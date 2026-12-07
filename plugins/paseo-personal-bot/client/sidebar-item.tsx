import {
  type PluginSidebarItemProps,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import {
  PERSONAL_BOT_HUB_SCREEN_ID,
  personalBotSettings,
} from "../shared/contracts";
import { messages } from "./translations";

export function PersonalBotSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(personalBotSettings);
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
