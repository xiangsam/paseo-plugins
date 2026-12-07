import {
  type PluginScreenProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  deleteRoutineRpc,
  listRoutinesRpc,
  runRoutineNowRpc,
  toggleRoutineRpc,
  upsertRoutineRpc,
  type RoutineItem,
  type RoutineSchedule,
} from "../shared/contracts";
import { messages } from "./translations";

type PluginTheme = PluginScreenProps["theme"];

interface RoutinesTabProps {
  theme: PluginTheme;
  activeBotAgentId: string | null;
  onRoutineStarted: (agentId: string) => void;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatScheduleBadge(
  schedule: RoutineSchedule,
  t: ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"],
): string {
  if (schedule.kind === "daily") {
    return `${t("scheduleDailyPrefix")} ${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
  }
  return `${t("scheduleEveryPrefix")} ${schedule.minutes} ${t("scheduleMinutesUnit")}`;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function RoutinesTab({
  theme,
  activeBotAgentId,
  onRoutineStarted,
}: RoutinesTabProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const listRoutines = useRpc(listRoutinesRpc);
  const upsertRoutine = useRpc(upsertRoutineRpc);
  const toggleRoutine = useRpc(toggleRoutineRpc);
  const deleteRoutine = useRpc(deleteRoutineRpc);
  const runRoutineNow = useRpc(runRoutineNowRpc);

  const [routines, setRoutines] = useState<RoutineItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showCreator, setShowCreator] = useState(false);

  // New routine draft
  const [title, setTitle] = useState("");
  const [scheduleKind, setScheduleKind] = useState<"daily" | "interval">("daily");
  const [dailyTime, setDailyTime] = useState("09:00");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [prompt, setPrompt] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await listRoutines({});
      setRoutines(res.routines);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [listRoutines, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = useCallback(
    async (item: RoutineItem) => {
      setBusyId(item.id);
      try {
        const res = await toggleRoutine({ id: item.id, enabled: !item.enabled });
        if (!res.ok) {
          toast.error(res.error ?? "Failed to update schedule");
          return;
        }
        await load();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusyId(null);
      }
    },
    [load, toast, toggleRoutine],
  );

  const handleRunNow = useCallback(
    async (item: RoutineItem) => {
      setBusyId(item.id);
      try {
        const res = await runRoutineNow({
          id: item.id,
          ...(activeBotAgentId ? { agentId: activeBotAgentId } : {}),
        });
        if (!res.ok || !res.agentId) {
          toast.error(res.error ?? "Failed to run routine");
          return;
        }
        toast.show(t("routineTriggeredToast"), { variant: "success" });
        await load();
        onRoutineStarted(res.agentId);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusyId(null);
      }
    },
    [activeBotAgentId, load, onRoutineStarted, runRoutineNow, t, toast],
  );

  const handleDelete = useCallback(
    async (item: RoutineItem) => {
      setBusyId(item.id);
      try {
        const res = await deleteRoutine({ id: item.id });
        if (!res.ok) {
          toast.error(res.error ?? "Failed to delete routine");
          return;
        }
        await load();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusyId(null);
      }
    },
    [deleteRoutine, load, toast],
  );

  const handleCreate = useCallback(async () => {
    if (!title.trim() || !prompt.trim()) return;
    let schedule: RoutineSchedule;
    if (scheduleKind === "daily") {
      const m = dailyTime.trim().match(/^(\d{1,2}):(\d{2})$/);
      const hour = m ? Math.min(23, Math.max(0, Number.parseInt(m[1]!, 10))) : 9;
      const minute = m ? Math.min(59, Math.max(0, Number.parseInt(m[2]!, 10))) : 0;
      schedule = { kind: "daily", hour, minute };
    } else {
      const parsed = Number.parseInt(intervalMinutes.trim(), 10);
      const minutes = Number.isFinite(parsed) ? Math.min(1440, Math.max(5, parsed)) : 60;
      schedule = { kind: "interval", minutes };
    }

    setBusyId("create");
    try {
      const res = await upsertRoutine({
        title: title.trim(),
        description: "",
        prompt: prompt.trim(),
        schedule,
        enabled: true,
        notifyOnRun: true,
      });
      if (!res.ok) {
        toast.error(res.error ?? "Failed to save routine");
        return;
      }
      setTitle("");
      setPrompt("");
      setShowCreator(false);
      toast.show(t("routineSavedToast"), { variant: "success" });
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  }, [dailyTime, intervalMinutes, load, prompt, scheduleKind, t, title, toast, upsertRoutine]);

  const inputWebReset =
    Platform.OS === "web"
      ? ({ outlineStyle: "none", outlineWidth: 0, boxShadow: "none" } as Record<string, unknown>)
      : null;

  return (
    <View style={{ gap: 12 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            {t("routinesTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("routinesSubtitle")}
          </Text>
        </View>
        <Pressable
          onPress={() => setShowCreator((v) => !v)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 11,
            paddingVertical: 6,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: showCreator ? theme.colors.accent : theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
          })}
        >
          <Icon name={showCreator ? "X" : "Plus"} size={12} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
            {showCreator ? t("cancelAction") : t("newRoutineAction")}
          </Text>
        </Pressable>
      </View>

      {showCreator ? (
        <View
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface1,
            padding: 14,
            gap: 10,
          }}
        >
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder={t("routineTitlePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              {
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                paddingHorizontal: 10,
                paddingVertical: 8,
                color: theme.colors.foreground,
                fontSize: 13,
              },
              inputWebReset,
            ]}
          />

          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {(["daily", "interval"] as const).map((kind) => {
              const active = scheduleKind === kind;
              return (
                <Pressable
                  key={kind}
                  onPress={() => setScheduleKind(kind)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 12,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {kind === "daily" ? t("scheduleDailyPrefix") : t("scheduleEveryPrefix")}
                  </Text>
                </Pressable>
              );
            })}

            <TextInput
              value={scheduleKind === "daily" ? dailyTime : intervalMinutes}
              onChangeText={scheduleKind === "daily" ? setDailyTime : setIntervalMinutes}
              placeholder={scheduleKind === "daily" ? "09:00" : "60"}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                {
                  width: 96,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: theme.colors.foreground,
                  fontSize: 12.5,
                },
                inputWebReset,
              ]}
            />
            {scheduleKind === "interval" ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("scheduleMinutesUnit")}
              </Text>
            ) : null}
          </View>

          <TextInput
            value={prompt}
            onChangeText={setPrompt}
            placeholder={t("routinePromptPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={[
              {
                minHeight: 68,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                paddingHorizontal: 10,
                paddingVertical: 8,
                color: theme.colors.foreground,
                fontSize: 13,
              },
              inputWebReset,
            ]}
          />

          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <Pressable
              disabled={busyId === "create" || !title.trim() || !prompt.trim()}
              onPress={() => void handleCreate()}
              style={({ pressed }) => ({
                paddingHorizontal: 14,
                paddingVertical: 7,
                borderRadius: 999,
                backgroundColor: theme.colors.accent,
                opacity:
                  busyId === "create" || !title.trim() || !prompt.trim()
                    ? 0.45
                    : pressed
                      ? 0.85
                      : 1,
              })}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 12.5,
                  fontWeight: "600",
                }}
              >
                {t("saveRoutineAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {routines.map((routine) => {
        const isBusy = busyId === routine.id;
        return (
          <View
            key={routine.id}
            style={{
              borderRadius: 12,
              borderWidth: 1,
              borderColor: routine.enabled ? theme.colors.accent : theme.colors.border,
              backgroundColor: theme.colors.surface1,
              padding: 14,
              gap: 10,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 10,
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Icon
                    name="Clock"
                    size={13}
                    color={routine.enabled ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}
                    numberOfLines={1}
                  >
                    {routine.title}
                  </Text>
                  <View
                    style={{
                      paddingHorizontal: 7,
                      paddingVertical: 1.5,
                      borderRadius: 999,
                      backgroundColor: theme.colors.surface2,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                      {formatScheduleBadge(routine.schedule, t)}
                    </Text>
                  </View>
                </View>

                {routine.description ? (
                  <Text
                    style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}
                  >
                    {routine.description}
                  </Text>
                ) : null}

                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {routine.enabled
                    ? `${t("nextRunLabel")}: ${formatShortTime(routine.nextRunAt)}`
                    : t("schedulePausedLabel")}
                  {routine.lastRunAt
                    ? ` · ${t("lastRunLabel")}: ${formatShortTime(routine.lastRunAt)}`
                    : ""}
                </Text>
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Pressable
                  disabled={isBusy}
                  onPress={() => void handleToggle(routine)}
                  style={({ pressed }) => ({
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: routine.enabled ? theme.colors.statusSuccess : theme.colors.border,
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                    opacity: isBusy ? 0.5 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: routine.enabled
                        ? theme.colors.statusSuccess
                        : theme.colors.foregroundMuted,
                      fontSize: 11.5,
                      fontWeight: "600",
                    }}
                  >
                    {routine.enabled ? t("scheduleOnLabel") : t("scheduleOffLabel")}
                  </Text>
                </Pressable>

                <Pressable
                  disabled={isBusy}
                  onPress={() => void handleRunNow(routine)}
                  style={({ pressed }) => ({
                    paddingHorizontal: 11,
                    paddingVertical: 5,
                    borderRadius: 999,
                    backgroundColor: theme.colors.accent,
                    opacity: isBusy ? 0.5 : pressed ? 0.85 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: 11.5,
                      fontWeight: "600",
                    }}
                  >
                    {t("runNow")}
                  </Text>
                </Pressable>

                {!routine.builtIn ? (
                  <Pressable
                    disabled={isBusy}
                    onPress={() => void handleDelete(routine)}
                    style={{ padding: 5, opacity: isBusy ? 0.4 : 0.75 }}
                  >
                    <Icon name="Trash2" size={13} color={theme.colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
            </View>
          </View>
        );
      })}
    </View>
  );
}
