import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  archiveAgentRpc,
  archiveBotChatRpc,
  archiveWorkspaceRpc,
  BOT_DISPATCHED_BY_LABEL,
  BOT_HANDOFF_ID_LABEL,
  BOT_RISK_LEVEL_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  BOT_TASK_TITLE_LABEL,
  DEFAULT_PERSONAL_BOT_SETTINGS,
  deleteRoutineRpc,
  ensureBotRpc,
  getHubStateRpc,
  getMemoryRpc,
  hostBridgeReplyRpc,
  hostBridgeSub,
  listRoutinesRpc,
  newBotChatRpc,
  personalBotSettings,
  readFilePreviewRpc,
  registerAppHostsRpc,
  runRoutineNowRpc,
  saveMemoryRpc,
  sendToBotRpc,
  undoMemoryRpc,
  toggleRoutineRpc,
  upsertRoutineRpc,
  type DispatchCardStatus,
  type PersonalBotSettings,
} from "./shared/contracts";
import {
  appendDispatchCard,
  archiveAgentAcrossHosts,
  archiveCommanderChat,
  archiveWorkspaceAcrossHosts,
  buildMultiHostHubState,
  createCommanderChat,
  discoverRunningRemoteWorkers,
  ensureCommanderBot,
  listCommanderAgents,
  mergeTrackedWorkersIntoHub,
  getPendingHandoff,
} from "./server/bot-manager";
import {
  buildPersonalBotSystemPrompt,
  createPersonalBotTools,
} from "./server/bot-tools";
import { clearWorkerAttention } from "./server/attention-cleaner";
import { CommanderWaker, shouldSendWorkerNotification } from "./server/commander-wake";
import { readFilePreview } from "./server/file-preview";
import { MultiHostBridge } from "./server/host-bridge";
import { readDoc, readMemory, readProjects, undoDoc, writeDoc } from "./server/memory-store";
import { ProactiveHeartbeat } from "./server/proactive-heartbeat";
import { RoutineScheduler } from "./server/routine-scheduler";
import { RemoteWorkerMonitor } from "./server/worker-monitor";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(personalBotSettings);
  const bridge = new MultiHostBridge();
  const cleanups: Array<() => void> = [];

  async function readSettings(): Promise<PersonalBotSettings> {
    const state = await settingsHandle.read();
    return state.status === "ready" ? state.values : DEFAULT_PERSONAL_BOT_SETTINGS;
  }

  const waker = new CommanderWaker({ coalesceMs: 5_000 });
  const scheduler = new RoutineScheduler(readSettings, server.notifications);
  const workerMonitor = new RemoteWorkerMonitor(readSettings, bridge, server.notifications, waker, {
    ambientReconcileIntervalMs: 20_000,
    reconcileRunning: async (paseo) => {
      const settings = await readSettings();
      return discoverRunningRemoteWorkers(paseo, bridge, settings);
    },
    clearAttention: async ({ hostId, hostLabel, agentId }) => {
      const settings = await readSettings();
      return clearWorkerAttention({
        agentId,
        isLocal: false,
        hostId,
        hostLabel,
        remoteSshHosts: settings.remoteSshHosts,
        remoteHosts: [{ serverId: hostId, label: hostLabel, status: "online" }],
      });
    },
  });
  const heartbeat = new ProactiveHeartbeat(readSettings, bridge);
  const commanderTools = createPersonalBotTools(readSettings, bridge, workerMonitor);

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }) => {
      if (request.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER) {
        return;
      }
      const [settings, memory, projects] = await Promise.all([
        readSettings(),
        readMemory().catch(() => null),
        readProjects().catch(() => null),
      ]);
      const handoffId = request.labels?.[BOT_HANDOFF_ID_LABEL];
      const handoffContext = handoffId ? getPendingHandoff(handoffId) : undefined;
      const prompt = buildPersonalBotSystemPrompt(
        settings,
        memory?.content,
        handoffContext,
        projects?.content,
        workerMonitor.listRecentDirectActivity(8),
      );
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
        tools: [...request.tools, ...commanderTools],
      };
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      workerMonitor.attachPaseo(paseo);
      heartbeat.attachPaseo(paseo);
      const settings = await readSettings();
      if (
        !settings.autoReportWorkers &&
        !settings.notifyOnWorkerEvent &&
        !settings.autoWakeCommander
      ) {
        return;
      }

      const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
      const snapshot = refreshed?.agent;
      if (snapshot?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER || snapshot?.archivedAt) {
        return;
      }
      const dispatchedBy = snapshot?.labels?.[BOT_DISPATCHED_BY_LABEL];
      const localBotTurn = workerMonitor.consumeLocalBotTurn(agent.id);
      const isBotInitiatedTurn = Boolean(localBotTurn);
      const isExternalSession = !isBotInitiatedTurn;

      const dir = await paseo.hosts.list().catch(() => null);
      const hostId = dir?.self.serverId;
      const hostLabel = dir?.self.label;

      const taskTitle =
        snapshot?.labels?.[BOT_TASK_TITLE_LABEL] ||
        agent.title ||
        `Task ${agent.id.slice(0, 7)}`;
      const workspaceId = agent.workspaceId ?? "";
      const workspaceName = path.basename(agent.cwd) || workspaceId;

      // For local sessions the user is actively chatting in directly (including previously
      // Bot-dispatched sessions that the user later resumed in their own tab), stay silent on
      // normal completions (recording only a compact freshness note) and interrupt Personal Bot
      // only on unexpected failures.
      if (isExternalSession && outcome.kind !== "failed") {
        if (outcome.kind === "completed") {
          const tail = await paseo.agents
            .ref(agent.id)
            .timeline.refetch({ direction: "tail", limit: 4 })
            .catch(() => null);
          const lastMsg = [...(tail?.entries ?? [])]
            .reverse()
            .find(
              (e) =>
                e.item.type === "assistant_message" &&
                "text" in e.item &&
                typeof e.item.text === "string" &&
                e.item.text.trim(),
            );
          const latestReply =
            lastMsg && "text" in lastMsg.item && typeof lastMsg.item.text === "string"
              ? lastMsg.item.text.trim().slice(0, 220)
              : undefined;
          workerMonitor.recordDirectActivity({
            hostId: hostId ?? "local",
            hostLabel: hostLabel ?? "local",
            workspaceId,
            workspaceName,
            agentId: agent.id,
            taskTitle,
            provider: snapshot?.model
              ? `${snapshot.provider}/${snapshot.model}`
              : agent.provider,
            finishedAt: snapshot?.updatedAt ?? new Date().toISOString(),
            summary: latestReply,
          });
        }
        return;
      }

      const botAgentId =
        localBotTurn?.botAgentId ||
        dispatchedBy ||
        (await listCommanderAgents(paseo).catch(() => []))[0]?.id;
      if (!botAgentId || botAgentId === agent.id) return;

      const status: DispatchCardStatus =
        outcome.kind === "failed"
          ? "failed"
          : outcome.kind === "completed"
            ? "completed"
            : "idle";

      let latestReplyFull: string | undefined;
      if (outcome.kind === "completed") {
        const tail = await paseo.agents
          .ref(agent.id)
          .timeline.refetch({ direction: "tail", limit: 4 })
          .catch(() => null);
        const lastMsg = [...(tail?.entries ?? [])]
          .reverse()
          .find(
            (e) =>
              e.item.type === "assistant_message" &&
              "text" in e.item &&
              typeof e.item.text === "string" &&
              e.item.text.trim(),
          );
        if (lastMsg && "text" in lastMsg.item && typeof lastMsg.item.text === "string") {
          latestReplyFull = lastMsg.item.text.trim();
        }
      }

      const summary =
        outcome.kind === "failed"
          ? outcome.error.message
          : outcome.kind === "canceled"
            ? outcome.reason
            : latestReplyFull?.slice(0, 260);

      const wakeDetail =
        outcome.kind === "failed"
          ? outcome.error.message
          : outcome.kind === "canceled"
            ? outcome.reason
            : latestReplyFull?.slice(0, 700);

      if (settings.autoReportWorkers) {
        await appendDispatchCard(paseo, botAgentId, {
          taskTitle,
          hostId,
          hostLabel,
          workspaceId,
          workspaceName,
          agentId: agent.id,
          status,
          summary,
          provider: snapshot?.model
            ? `${snapshot.provider}/${snapshot.model}`
            : agent.provider,
        });
      }

      const resolvedRiskLevel =
        snapshot?.labels?.[BOT_RISK_LEVEL_LABEL] === "low" ||
        snapshot?.labels?.[BOT_RISK_LEVEL_LABEL] === "high"
          ? snapshot.labels[BOT_RISK_LEVEL_LABEL]
          : "medium";

      if (
        settings.notifyOnWorkerEvent &&
        shouldSendWorkerNotification(status, resolvedRiskLevel)
      ) {
        await server.notifications
          .send({
            title: `${settings.botName || "Personal Bot"} · ${taskTitle}`,
            body:
              outcome.kind === "failed"
                ? `Failed: ${outcome.error.message}`
                : `Finished a turn in ${workspaceName}`,
            key: `pb-turn-${agent.id}-${outcome.kind}`,
            open: { type: "agent", agentId: agent.id },
          })
          .catch(() => undefined);
      }

      if (
        settings.autoWakeCommander &&
        snapshot?.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER &&
        (outcome.kind === "completed" || outcome.kind === "failed")
      ) {
        void waker.wake(paseo, settings, {
          botAgentId,
          workerAgentId: agent.id,
          hostId,
          hostLabel,
          workspaceId,
          workspaceName,
          taskTitle,
          status,
          riskLevel: resolvedRiskLevel,
          source: isExternalSession ? "external" : "dispatched",
          summary: wakeDetail,
          provider: snapshot?.model
            ? `${snapshot.provider}/${snapshot.model}`
            : agent.provider,
          eventKey: `${snapshot?.updatedAt ?? ""}:${outcome.kind}`,
        });
      }

      // Auto-clear the local worker's unread dot once Personal Bot has ingested its clean completion
      if (
        outcome.kind === "completed" &&
        !isExternalSession &&
        (settings.autoWakeCommander || settings.autoReportWorkers)
      ) {
        void clearWorkerAttention({ agentId: agent.id, isLocal: true }).catch(() => false);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
      const settings = await readSettings();
      if (
        !settings.autoReportWorkers &&
        !settings.notifyOnWorkerEvent &&
        !settings.autoWakeCommander
      ) {
        return;
      }

      const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
      const snapshot = refreshed?.agent;
      if (snapshot?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER || snapshot?.archivedAt) {
        return;
      }
      const dispatchedBy = snapshot?.labels?.[BOT_DISPATCHED_BY_LABEL];
      // Only interrupt Personal Bot for permission prompts on turns initiated by Personal Bot;
      // when the user is chatting directly in a local tab, Paseo already shows the approval UI.
      if (!workerMonitor.isLocalBotTurnActive(agent.id)) {
        return;
      }
      const isExternalSession = false;
      const botAgentId =
        dispatchedBy || (await listCommanderAgents(paseo).catch(() => []))[0]?.id;
      if (!botAgentId || botAgentId === agent.id) return;

      const dir = await paseo.hosts.list().catch(() => null);
      const taskTitle =
        snapshot?.labels?.[BOT_TASK_TITLE_LABEL] ||
        agent.title ||
        `Task ${agent.id.slice(0, 7)}`;
      const workspaceId = agent.workspaceId ?? "";
      const workspaceName = path.basename(agent.cwd) || workspaceId;

      if (settings.autoReportWorkers) {
        await appendDispatchCard(paseo, botAgentId, {
          taskTitle,
          hostId: dir?.self.serverId,
          hostLabel: dir?.self.label,
          workspaceId,
          workspaceName,
          agentId: agent.id,
          status: "needs_input",
          summary: request.title || request.name,
        });
      }

      if (settings.notifyOnWorkerEvent) {
        await server.notifications
          .send({
            title: `Needs approval · ${taskTitle}`,
            body: request.title || `${workspaceName} is waiting for permission`,
            key: `pb-perm-${agent.id}-${request.id}`,
            open: { type: "agent", agentId: agent.id },
          })
          .catch(() => undefined);
      }

      if (
        settings.autoWakeCommander &&
        snapshot?.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER
      ) {
        void waker.wake(paseo, settings, {
          botAgentId,
          workerAgentId: agent.id,
          hostId: dir?.self.serverId,
          hostLabel: dir?.self.label,
          workspaceId,
          workspaceName,
          taskTitle,
          status: "needs_input",
          source: isExternalSession ? "external" : "dispatched",
          summary: request.title || request.name,
          provider: snapshot?.model
            ? `${snapshot.provider}/${snapshot.model}`
            : agent.provider,
        });
      }
    }),
  );

  server.handle(registerAppHostsRpc, async ({ hosts }, { paseo }) => {
    bridge.updateAppHosts(hosts);
    workerMonitor.onHostsUpdated(paseo);
    return { ok: true };
  });

  server.handle(hostBridgeSub, async (_input, { paseo, push, signal }) => {
    scheduler.attachPaseo(paseo);
    workerMonitor.onBridgeConnected(paseo);
    heartbeat.attachPaseo(paseo);
    await bridge.addSubscriber(push, signal);
  });

  server.handle(hostBridgeReplyRpc, async (reply) => {
    bridge.resolveReply(reply);
    return { ok: true };
  });

  server.handle(getHubStateRpc, async (_input, { paseo }) => {
    scheduler.attachPaseo(paseo);
    workerMonitor.attachPaseo(paseo);
    heartbeat.attachPaseo(paseo);
    const settings = await readSettings();
    const rawHub = await buildMultiHostHubState(paseo, bridge, settings);
    const hub = mergeTrackedWorkersIntoHub(rawHub, workerMonitor.listTracked());
    if (hub.bot?.agentId) {
      const selfHostIds = new Set(hub.hosts.filter((h) => h.isSelf).map((h) => h.serverId));
      workerMonitor.adoptRunningWorkers(
        hub.dispatchedWorkers
          .filter((w) => !selfHostIds.has(w.hostId))
          .map((w) => ({ ...w, botAgentId: hub.bot!.agentId, source: "external" as const })),
      );
    }
    return hub;
  });

  server.handle(listRoutinesRpc, async (_input, { paseo }) => {
    scheduler.attachPaseo(paseo);
    return { routines: await scheduler.list() };
  });

  server.handle(upsertRoutineRpc, async (input, { paseo }) => {
    scheduler.attachPaseo(paseo);
    try {
      const routine = await scheduler.upsert(input);
      return { ok: true, routine };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(toggleRoutineRpc, async ({ id, enabled }, { paseo }) => {
    scheduler.attachPaseo(paseo);
    const routine = await scheduler.toggle(id, enabled);
    if (!routine) return { ok: false, error: "Routine not found" };
    return { ok: true, routine };
  });

  server.handle(deleteRoutineRpc, async ({ id }) => {
    const deleted = await scheduler.remove(id);
    if (!deleted) return { ok: false, error: "Routine not found" };
    return { ok: true };
  });

  server.handle(runRoutineNowRpc, async ({ id, agentId }, { paseo }) => {
    return scheduler.runNow(id, paseo, agentId);
  });

  server.handle(getMemoryRpc, async ({ doc }) => {
    try {
      const snap = await readDoc(doc ?? "memory");
      return { ok: true, ...snap };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(saveMemoryRpc, async ({ doc, content }) => {
    try {
      const snap = await writeDoc(doc ?? "memory", content);
      return { ok: true, ...snap };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(undoMemoryRpc, async ({ doc }) => {
    try {
      const res = await undoDoc(doc ?? "memory");
      if (!res.ok || !res.snapshot) {
        return { ok: false, error: res.error ?? "No previous snapshot" };
      }
      return { ok: true, ...res.snapshot };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(ensureBotRpc, async (_input, { paseo }) => {
    workerMonitor.attachPaseo(paseo);
    heartbeat.attachPaseo(paseo);
    try {
      const settings = await readSettings();
      const result = await ensureCommanderBot(paseo, settings);
      return { ok: true, ...result };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(newBotChatRpc, async ({ title, provider, thinkingOptionId, replaceEmptyAgentId, carryContext }, { paseo }) => {
    try {
      const settings = await readSettings();
      const created = await createCommanderChat(paseo, settings, {
        title,
        provider,
        thinkingOptionId,
        replaceEmptyAgentId,
        carryContext,
      });
      return { ok: true, ...created };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(archiveBotChatRpc, async ({ agentId }, { paseo }) => {
    try {
      const settings = await readSettings();
      const result = await archiveCommanderChat(paseo, settings, agentId);
      return { ok: true, ...result };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(sendToBotRpc, async ({ prompt, agentId }, { paseo }) => {
    workerMonitor.attachPaseo(paseo);
    try {
      const settings = await readSettings();
      if (agentId) {
        const snap = await paseo.agents.ref(agentId).refresh().catch(() => null);
        if (snap?.agent && !snap.agent.archivedAt) {
          await paseo.agents.ref(agentId).send(prompt);
          return {
            ok: true,
            workspaceId: snap.agent.workspaceId ?? undefined,
            agentId,
          };
        }
      }
      const bot = await ensureCommanderBot(paseo, settings);
      await paseo.agents.ref(bot.agentId).send(prompt);
      return {
        ok: true,
        workspaceId: bot.workspaceId,
        agentId: bot.agentId,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(archiveWorkspaceRpc, async ({ hostId, workspaceId }, { paseo }) => {
    try {
      const res = await archiveWorkspaceAcrossHosts(paseo, bridge, {
        hostQuery: hostId,
        workspaceId,
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(archiveAgentRpc, async ({ hostId, agentId }, { paseo }) => {
    try {
      const res = await archiveAgentAcrossHosts(paseo, bridge, {
        hostQuery: hostId,
        agentId,
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(readFilePreviewRpc, async ({ path: filePath, hostId, hostLabel }, { paseo }) => {
    try {
      const [settings, hostInfo] = await Promise.all([
        readSettings(),
        bridge.listKnownHosts(paseo),
      ]);
      const remoteHosts = hostInfo.hosts
        .filter((h) => !h.isSelf)
        .map((h) => ({ serverId: h.serverId, label: h.label, status: h.status }));
      return await readFilePreview({
        filePath,
        localHostLabel: hostInfo.selfLabel,
        remoteHosts,
        remoteSshHosts: settings.remoteSshHosts,
        preferredHostId: hostId,
        preferredHostLabel: hostLabel,
      });
    } catch (error) {
      return {
        ok: false,
        path: filePath,
        fileName: path.basename(filePath) || filePath,
        source: "none" as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  return () => {
    heartbeat.dispose();
    waker.dispose();
    workerMonitor.dispose();
    scheduler.dispose();
    bridge.dispose();
    for (const cleanup of cleanups) cleanup();
  };
}
