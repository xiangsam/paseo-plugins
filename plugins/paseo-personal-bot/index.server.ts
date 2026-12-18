import crypto from "node:crypto";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  isStructuredQuestionPermission,
  isStructuredQuestionPermissionEvent,
} from "./shared/question-form";
import {
  archiveAgentRpc,
  archiveBotChatRpc,
  archiveWorkspaceRpc,
  BOT_DISPATCHED_BY_LABEL,
  BOT_HANDOFF_ID_LABEL,
  BOT_RISK_LEVEL_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_HOUSEKEEPER,
  BOT_ROLE_LABEL,
  BOT_TASK_TITLE_LABEL,
  DEFAULT_PERSONAL_BOT_SETTINGS,
  deleteRoutineRpc,
  ensureBotRpc,
  exportMigrationBundleRpc,
  getHubStateRpc,
  getManagedSessionsRpc,
  getMemoryRpc,
  getDelegatedParentAgentId,
  handOffSessionRpc,
  hasPendingSubagentCallback,
  hostBridgeReplyRpc,
  hostBridgeSub,
  importMigrationBundleRpc,
  isDelegatedSubagent,
  listRoutinesRpc,
  newBotChatRpc,
  personalBotSettings,
  readFilePreviewRpc,
  registerAppHostsRpc,
  releaseSessionRpc,
  runRoutineNowRpc,
  saveMemoryRpc,
  sendToBotRpc,
  syncSessionOwnershipRpc,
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
  archiveWorkspaceIfEmpty,
  buildMultiHostHubState,
  buildUnifiedInboxFeedContext,
  createCommanderChat,
  discoverRunningRemoteWorkers,
  ensureCommanderBot,
  ensureHousekeeperAgent,
  ensureProjectThread,
  getCommanderThreadMeta,
  inspectWorkerAcrossHosts,
  listCommanderAgents,
  mergeTrackedWorkersIntoHub,
  getPendingHandoff,
  resolveCommanderThreadForProject,
  resolveProjectNameForWorker,
} from "./server/bot-manager";
import {
  buildHousekeeperSystemPrompt,
  buildPersonalBotSystemPrompt,
  createPersonalBotTools,
  HOUSEKEEPER_TOOL_NAMES,
} from "./server/bot-tools";
import {
  buildFinalPromptWithAttachments,
  persistUploadedFiles,
  persistUploadedImages,
  readMessageImages,
  recordMessageImages,
} from "./server/attachments";
import { clearWorkerAttention } from "./server/attention-cleaner";
import {
  CommanderWaker,
  formatWorkerWakeSnippet,
  isCommanderBusyStatus,
  shouldSendWorkerNotification,
} from "./server/commander-wake";
import { readFilePreview } from "./server/file-preview";
import { MultiHostBridge } from "./server/host-bridge";
import { readDoc, readMemory, undoDoc, writeDoc } from "./server/memory-store";
import {
  exportVesperMigrationBundle,
  importVesperMigrationBundle,
} from "./server/migration";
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
  const scheduler = new RoutineScheduler(readSettings, server.notifications, {
    sendWhenIdle: (paseo, botAgentId, prompt, settings) =>
      waker.enqueueIdleAction(
        paseo,
        botAgentId,
        async (resolvedId) => {
          await paseo.agents.ref(resolvedId).send(prompt);
        },
        settings,
      ),
  });
  const workerMonitor = new RemoteWorkerMonitor(readSettings, bridge, server.notifications, waker, {
    ambientReconcileIntervalMs: 20_000,
    reconcileRunning: async (paseo) => {
      const settings = await readSettings();
      return discoverRunningRemoteWorkers(paseo, bridge, settings);
    },
    resolveReportBotAgentId: async (paseo, settings, entry, cwd) => {
      const projectName = await resolveProjectNameForWorker(paseo, bridge, settings, {
        hostId: entry.hostId,
        workspaceId: entry.workspaceId,
        cwd,
        explicitProject: entry.projectName,
      });
      if (!projectName) return null;
      const routed = await resolveCommanderThreadForProject(
        paseo,
        settings,
        projectName,
        entry.botAgentId,
      );
      return routed?.agentId ?? null;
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
  const heartbeat = new ProactiveHeartbeat(readSettings, bridge, {
    isManagedSession: (hostId, agentId) => {
      const key = `${hostId}:${agentId}`;
      if (workerMonitor.isSessionReleased(hostId, agentId)) return false;
      return workerMonitor.listManagedSessionKeys(hostId).includes(key);
    },
    checkArchiveCandidate: ({
      hostId,
      agentId,
      isDispatched,
      status,
      updatedAt,
      lastUserMessageAt,
      delayMs,
      nowMs,
    }) =>
      workerMonitor.getAutoArchiveEligibility(
        hostId,
        agentId,
        { isDispatched, status, updatedAt, lastUserMessageAt },
        delayMs,
        nowMs,
      ),
    resolveArchiveAgentId: async (paseo, settings) => {
      const hk = await ensureHousekeeperAgent(paseo, settings);
      return hk.agentId;
    },
    sendWakePrompt: async (paseo, settings, botAgentId, prompt) => {
      await waker.enqueueIdleAction(
        paseo,
        botAgentId,
        async (resolvedId) => {
          await paseo.agents.ref(resolvedId).send(prompt);
        },
        settings,
      );
    },
  });
  const commanderTools = createPersonalBotTools(readSettings, bridge, workerMonitor);
  const housekeeperTools = commanderTools.filter((tool) => HOUSEKEEPER_TOOL_NAMES.has(tool.name));

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      const role = request.labels?.[BOT_ROLE_LABEL];
      if (role === BOT_ROLE_HOUSEKEEPER) {
        const settings = await readSettings();
        // Omit mutable PROJECTS.md from Housekeeper's system prompt so prompt-cache prefix
        // stays byte-stable across 10-minute sweeps; Housekeeper reads PROJECTS.md via tool.
        const prompt = buildHousekeeperSystemPrompt(settings);
        return {
          ...request,
          env: {
            ...request.env,
            PASEO_VESPER_ROLE: BOT_ROLE_HOUSEKEEPER,
            PASEO_VESPER_BOT_NAME: settings.botName || "Vesper",
          },
          appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
          tools: [...request.tools, ...housekeeperTools],
        };
      }
      if (role !== BOT_ROLE_COMMANDER) {
        return;
      }
      // Prefix-cache stability: NEVER embed frequently-mutating state (PROJECTS.md,
      // recentDirectActivity, or transient connected hostLabels) in the system prompt prefix!
      // Paseo collects idle Pi runtimes after ~60m and re-runs `agent.open.before` on wake;
      // any single byte change here invalidates the entire 100k–350k KV cache.
      // Vesper reads live PROJECTS.md via `personal_bot_projects_read` and live
      // `recentDirectActivity` + host labels via `personal_bot_overview` at the conversation tail.
      const [settings, memory] = await Promise.all([
        readSettings(),
        readMemory().catch(() => null),
      ]);
      const handoffId = request.labels?.[BOT_HANDOFF_ID_LABEL];
      const handoffContext = handoffId ? getPendingHandoff(handoffId) : undefined;
      const threadMeta = getCommanderThreadMeta({
        title: request.title,
        labels: request.labels,
      });
      const prompt = buildPersonalBotSystemPrompt(
        settings,
        memory?.content,
        handoffContext,
        undefined,
        undefined,
        undefined,
        {
          title: request.title || settings.botName || "Vesper",
          threadKind: threadMeta.threadKind,
          projectName: threadMeta.projectName,
        },
      );
      const disabledSet = new Set(request.capabilities?.disabledTools ?? []);
      const blockedNames = commanderTools
        .filter((tool) => disabledSet.has(tool.name))
        .map((tool) => tool.name);
      if (request.purpose === "interactive" && blockedNames.length > 0) {
        console.warn(
          `[paseo-personal-bot] Commander session ${request.agentId} (${request.provider}) has disabledTools blocking commander tools: [${blockedNames.join(", ")}]`,
        );
      }

      // Always attach prompt & commanderTools unconditionally: some providers (e.g. Pi) may
      // report capabilities.tools=false in 0.21.3 even though Paseo still bridges plugin tools
      // into the live session when returned here.
      return {
        ...request,
        env: {
          ...request.env,
          PASEO_VESPER_ROLE: BOT_ROLE_COMMANDER,
          PASEO_VESPER_BOT_NAME: settings.botName || "Vesper",
        },
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
        tools: [...request.tools, ...commanderTools],
      };
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      // Wake any queued auto-report/dispatch-card deliveries waiting for this commander
      // thread to finish its active turn (0ms latency, O(1) no-op for non-waiters).
      waker.notifyCommanderIdle(agent.id);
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
      if (
        snapshot?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER ||
        snapshot?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER ||
        snapshot?.archivedAt ||
        isDelegatedSubagent(snapshot)
      ) {
        return;
      }
      // If a parent worker finished an intermediate turn while its delegated subagents or
      // background work are still running (or a subagent just finished and Paseo is about to
      // deliver its callback), wait for the final synthesis turn before reporting.
      if (outcome.kind === "completed") {
        const bgCount = snapshot?.backgroundWork?.count ?? 0;
        let hasRunningSubagent = bgCount > 0;
        let latestSubagentUpdatedAt: string | null = null;
        if (!hasRunningSubagent) {
          try {
            const activeList = await paseo.agents.list({
              scope: "active",
              includeBackground: true,
            } as Parameters<typeof paseo.agents.list>[0]);
            for (const entry of activeList.entries) {
              const child = entry.agent;
              if (child.archivedAt || child.id === agent.id) continue;
              if (getDelegatedParentAgentId(child) !== agent.id) continue;
              if (child.updatedAt) {
                if (
                  !latestSubagentUpdatedAt ||
                  Date.parse(child.updatedAt) > Date.parse(latestSubagentUpdatedAt)
                ) {
                  latestSubagentUpdatedAt = child.updatedAt;
                }
              }
              if (
                child.status === "running" ||
                child.status === "initializing" ||
                (child.pendingPermissions?.length ?? 0) > 0
              ) {
                hasRunningSubagent = true;
              }
            }
          } catch {
            // Best-effort
          }
        }
        if (
          hasRunningSubagent ||
          hasPendingSubagentCallback(snapshot?.updatedAt, latestSubagentUpdatedAt)
        ) {
          return;
        }
      }
      await workerMonitor.ensureReady();
      const dir = await paseo.hosts.list().catch(() => null);
      const hostId = dir?.self.serverId;
      const hostLabel = dir?.self.label;

      const dispatchedBy = snapshot?.labels?.[BOT_DISPATCHED_BY_LABEL];
      const localBotTurn = workerMonitor.consumeLocalBotTurn(agent.id);
      const managedAutonomousFallback =
        !localBotTurn &&
        workerMonitor.isManagedForAutonomousCompletion(hostId, agent.id, {
          lastUserMessageAt:
            (snapshot as { lastUserMessageAt?: string | null } | undefined)?.lastUserMessageAt ??
            null,
        });
      const isBotInitiatedTurn = Boolean(localBotTurn || managedAutonomousFallback);
      const isExternalSession = !isBotInitiatedTurn;

      const taskTitle =
        snapshot?.labels?.[BOT_TASK_TITLE_LABEL] ||
        agent.title ||
        `Task ${agent.id.slice(0, 7)}`;
      const workspaceId = agent.workspaceId ?? "";
      const workspaceName = path.basename(agent.cwd) || workspaceId;

      // For unmanaged/direct user sessions (not handed off to Vesper), stay completely silent
      // on completions, cancellations, AND errors — never interrupt Vesper or emit DispatchCards
      // for sessions the user is driving directly. Record only a compact freshness note on clean completion.
      if (isExternalSession) {
        // If this was originally a Vesper-dispatched worker and the user directly ran a turn
        // inside it (even from mobile/TUI), permanently mark it as user-taken-over so Vesper
        // never auto-archives it later.
        if (dispatchedBy && hostId) {
          workerMonitor.releaseSession(hostId, agent.id);
        }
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

      const fallbackBotAgentId =
        localBotTurn?.botAgentId ||
        dispatchedBy ||
        (await listCommanderAgents(paseo).catch(() => []))[0]?.id;
      const localProjectName = await resolveProjectNameForWorker(paseo, bridge, settings, {
        hostId,
        workspaceId,
        cwd: agent.cwd,
      }).catch(() => null);
      const routedLocalThread = await resolveCommanderThreadForProject(
        paseo,
        settings,
        localProjectName,
        fallbackBotAgentId,
      ).catch(() => null);
      const botAgentId = routedLocalThread?.agentId || fallbackBotAgentId;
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

      const wakeExcerpt =
        outcome.kind === "completed" ? formatWorkerWakeSnippet(latestReplyFull) : null;
      const wakeDetail =
        outcome.kind === "failed"
          ? outcome.error.message
          : outcome.kind === "canceled"
            ? outcome.reason
            : wakeExcerpt?.snippet;

      const emitLocalTurnCard =
        settings.autoReportWorkers &&
        (outcome.kind === "completed" || outcome.kind === "failed")
          ? async (resolvedBotId: string) => {
              await appendDispatchCard(paseo, resolvedBotId, {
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
          : undefined;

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
            title: `${settings.botName || "Vesper"} · ${taskTitle}`,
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
        void waker
          .wake(paseo, settings, {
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
            fullOutputChars: wakeExcerpt?.totalChars || undefined,
            outputTruncated: wakeExcerpt?.truncated || undefined,
            provider: snapshot?.model
              ? `${snapshot.provider}/${snapshot.model}`
              : agent.provider,
            eventKey: `${snapshot?.updatedAt ?? ""}:${outcome.kind}`,
            beforeSend: emitLocalTurnCard,
          })
          .then((wakeRes) => {
            if (wakeRes !== "failed" && outcome.kind === "completed" && !isExternalSession && hostId) {
              workerMonitor.markWorkerReported(hostId, agent.id, {
                workerUpdatedAt: snapshot?.updatedAt ?? null,
              });
            }
          });
      } else if (emitLocalTurnCard) {
        void waker.enqueueIdleAction(paseo, botAgentId, emitLocalTurnCard, settings).then(() => {
          if (outcome.kind === "completed" && !isExternalSession && hostId) {
            workerMonitor.markWorkerReported(hostId, agent.id, {
              workerUpdatedAt: snapshot?.updatedAt ?? null,
            });
          }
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
      // Structured `ask_user_question` / `AskUserQuestion` prompts render directly as
      // Paseo's native interactive choice box inside Vesper's chat view — never notify,
      // emit a `needs_input` card, or wake Vesper's LLM to paraphrase a questionnaire!
      if (isStructuredQuestionPermission(request)) {
        return;
      }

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
      if (
        snapshot?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER ||
        snapshot?.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER ||
        snapshot?.archivedAt ||
        isDelegatedSubagent(snapshot) ||
        isStructuredQuestionPermissionEvent(request, snapshot?.pendingPermissions)
      ) {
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

      const emitPermCard = settings.autoReportWorkers
        ? async (resolvedBotId: string) => {
            await appendDispatchCard(paseo, resolvedBotId, {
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
        : undefined;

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
          beforeSend: emitPermCard,
        });
      } else if (emitPermCard) {
        void waker.enqueueIdleAction(paseo, botAgentId, emitPermCard, settings);
      }
    }),
  );

  // Whenever ANY visible top-level agent is archived on this host (via Vesper, Paseo UI,
  // sidebar, or CLI), clean up tracking and cascade-archive its workspace if zero
  // subordinate visible/active agents remain.
  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      const dir = await paseo.hosts.list().catch(() => null);
      if (dir?.self.serverId) {
        workerMonitor.unmarkHandedOff(dir.self.serverId, agent.id);
        workerMonitor.untrack(dir.self.serverId, agent.id);
      }
      if (agent.workspaceId && !agent.background && !agent.parentAgentId) {
        await archiveWorkspaceIfEmpty(paseo, agent.workspaceId, agent.id).catch(() => undefined);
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
    const [rawHub, messageImages] = await Promise.all([
      buildMultiHostHubState(paseo, bridge, settings),
      readMessageImages(),
    ]);
    const hub = mergeTrackedWorkersIntoHub(rawHub, workerMonitor.listTracked());
    if (hub.bot?.agentId) {
      const selfHostIds = new Set(hub.hosts.filter((h) => h.isSelf).map((h) => h.serverId));
      workerMonitor.adoptRunningWorkers(
        hub.dispatchedWorkers
          .filter((w) => !selfHostIds.has(w.hostId))
          .map((w) => ({ ...w, botAgentId: hub.bot!.agentId, source: "external" as const })),
      );
    }
    return { ...hub, messageImages };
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

  server.handle(
    newBotChatRpc,
    async (
      {
        title,
        provider,
        thinkingOptionId,
        replaceEmptyAgentId,
        carryContext,
        mode,
        threadKind,
        projectName,
      },
      { paseo },
    ) => {
      try {
        const settings = await readSettings();
        if (mode === "thread" && projectName?.trim()) {
          const proj = await ensureProjectThread(paseo, settings, projectName.trim());
          if (proj) {
            return {
              ok: true,
              workspaceId: proj.workspaceId,
              agentId: proj.agentId,
              title: proj.title,
              threadKind: "project" as const,
              projectKey: proj.projectKey,
              created: proj.created,
            };
          }
        }
        const created = await createCommanderChat(paseo, settings, {
          title,
          provider,
          thinkingOptionId,
          replaceEmptyAgentId,
          carryContext,
          mode,
          threadKind,
          projectName,
        });
        return { ok: true, created: true, ...created };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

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

  server.handle(sendToBotRpc, async ({ prompt, agentId, images, files }, { paseo }) => {
    workerMonitor.attachPaseo(paseo);
    try {
      const settings = await readSettings();
      const { normalized: normalizedImages, persisted: persistedImages } =
        await persistUploadedImages(images);
      const persistedFiles = await persistUploadedFiles(files);
      const finalPrompt = buildFinalPromptWithAttachments(
        prompt,
        normalizedImages.length,
        persistedFiles,
      );
      const messageId = persistedImages.length > 0 ? crypto.randomUUID() : undefined;
      const sendOptions =
        normalizedImages.length > 0
          ? {
              images: normalizedImages,
              ...(messageId ? { messageId } : {}),
            }
          : undefined;
      const savedFiles =
        persistedFiles.length > 0
          ? persistedFiles.map((f) => ({
              name: f.name,
              savedPath: f.savedPath,
              size: f.size,
            }))
          : undefined;

      const recordImagesFor = async (targetAgentId: string, recordedText: string) => {
        if (persistedImages.length === 0) return;
        await recordMessageImages({
          agentId: targetAgentId,
          ...(messageId ? { messageId } : {}),
          text: recordedText,
          sentAtMs: Date.now(),
          images: persistedImages,
        });
      };

      const sendWithInboxAwareness = async (
        targetAgentId: string,
        workspaceId: string | undefined,
        isGeneralThread: boolean,
      ) => {
        let wirePrompt = finalPrompt;
        if (isGeneralThread) {
          const feedContext = await buildUnifiedInboxFeedContext(paseo, targetAgentId).catch(
            () => null,
          );
          if (feedContext) {
            wirePrompt = `${feedContext}\n\n${finalPrompt}`;
          }
        }
        await recordImagesFor(targetAgentId, wirePrompt);
        await paseo.agents.ref(targetAgentId).send(wirePrompt, sendOptions);
        return {
          ok: true as const,
          workspaceId,
          agentId: targetAgentId,
          ...(savedFiles ? { savedFiles } : {}),
        };
      };

      if (agentId) {
        const snap = await paseo.agents.ref(agentId).refresh().catch(() => null);
        if (snap?.agent && !snap.agent.archivedAt) {
          const isGeneral = getCommanderThreadMeta(snap.agent).threadKind === "general";
          return await sendWithInboxAwareness(
            agentId,
            snap.agent.workspaceId ?? undefined,
            isGeneral,
          );
        }
      }
      const bot = await ensureCommanderBot(paseo, settings);
      return await sendWithInboxAwareness(bot.agentId, bot.workspaceId, true);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(exportMigrationBundleRpc, async (_input, { paseo }) => {
    try {
      const settings = await readSettings();
      const bundle = await exportVesperMigrationBundle({ paseo, settings });
      return {
        ok: true,
        bundleJson: JSON.stringify(bundle, null, 2),
        sourceHostId: bundle.sourceHostId,
        sourceHostLabel: bundle.sourceHostLabel,
        threadCount: bundle.threads.length,
        memoryChars: bundle.memoryMd.length,
        projectsChars: bundle.projectsMd.length,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(
    importMigrationBundleRpc,
    async ({ bundleJson, recreateThreads, preserveProvider }, { paseo }) => {
      workerMonitor.attachPaseo(paseo);
      try {
        const currentSettings = await readSettings();
        const result = await importVesperMigrationBundle({
          paseo,
          bundleJson,
          currentSettings,
          reloadWorkerMonitor: () => workerMonitor.reloadFromDisk(),
          recreateThreads,
          preserveProvider,
        });
        return {
          ok: true,
          ...result,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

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
        force: true,
      });
      if (!res.ok) return { ok: false, error: res.error };
      if (res.hostId) {
        workerMonitor.unmarkHandedOff(res.hostId, agentId);
        workerMonitor.untrack(res.hostId, agentId);
      }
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

  server.handle(getManagedSessionsRpc, async (_input, { paseo }) => {
    workerMonitor.attachPaseo(paseo);
    const [settings, dir] = await Promise.all([
      readSettings(),
      paseo.hosts.list().catch(() => null),
      workerMonitor.ensureReady(),
    ]);
    const selfId = dir?.self.serverId ?? "";
    const managedKeys = new Set(workerMonitor.listManagedSessionKeys(selfId));
    // Also surface currently active local Bot-dispatched agents (when they haven't been
    // released or taken over by direct user chat) so managed badges stay accurate after reload.
    try {
      const localAgents = await paseo.agents.list({ scope: "active" });
      for (const entry of localAgents.entries) {
        const a = entry.agent;
        if (a.archivedAt || a.background) continue;
        if (!a.labels?.[BOT_DISPATCHED_BY_LABEL]) continue;
        if (selfId && workerMonitor.isSessionReleased(selfId, a.id)) continue;
        if (workerMonitor.getUnseenDirectActivity(selfId, a.id)) continue;
        if (selfId) managedKeys.add(`${selfId}:${a.id}`);
      }
    } catch {
      // Best-effort
    }
    return {
      botHostId: selfId,
      botName: settings.botName.trim() || "Vesper",
      managedKeys: [...managedKeys],
    };
  });

  server.handle(syncSessionOwnershipRpc, async (input, { paseo }) => {
    workerMonitor.attachPaseo(paseo);
    const [dir] = await Promise.all([
      paseo.hosts.list().catch(() => null),
      workerMonitor.ensureReady(),
    ]);
    const selfId = dir?.self.serverId ?? "";
    const isLocal = !selfId || input.hostId === selfId;
    return workerMonitor.reconcileActiveSession({
      hostId: input.hostId,
      isLocal,
      agentId: input.agentId,
      status: input.status,
      latestUserMessage: input.latestUserMessage,
    });
  });

  server.handle(handOffSessionRpc, async (input, { paseo }) => {
    workerMonitor.attachPaseo(paseo);
    try {
      const [settings, hostInfo] = await Promise.all([
        readSettings(),
        bridge.listKnownHosts(paseo),
      ]);
      const ensured = await ensureCommanderBot(paseo, settings);
      const botAgentId = ensured.agentId;
      const targetHost =
        hostInfo.hosts.find((h) => h.serverId === input.hostId) ?? null;
      const isLocal = targetHost ? targetHost.isSelf : input.hostId === hostInfo.selfId;
      const hostLabel = input.hostLabel || targetHost?.label || input.hostId;

      const detail = (await inspectWorkerAcrossHosts(paseo, bridge, {
        hostQuery: input.hostId,
        agentId: input.agentId,
        maxChars: 1_000,
        messageLimit: 6,
      }).catch(() => null)) as Record<string, unknown> | null;

      const rawStatus = String(detail?.status ?? "idle");
      const pendingPermissions = Number(detail?.pendingPermissions ?? 0);
      const requiresAttention = Boolean(detail?.requiresAttention);
      const attentionReason = String(detail?.attentionReason ?? "");
      const recentMessages = Array.isArray(detail?.recentMessages)
        ? (detail.recentMessages as Array<{ type?: string; text?: string }>)
        : [];
      const latestUser = [...recentMessages]
        .reverse()
        .find((m) => m.type === "user_message" && typeof m.text === "string" && m.text.trim())
        ?.text?.trim();
      const latestAssistant = [...recentMessages]
        .reverse()
        .find(
          (m) => m.type === "assistant_message" && typeof m.text === "string" && m.text.trim(),
        )
        ?.text?.trim();

      const resolvedWorkspaceId =
        input.workspaceId ||
        (typeof detail?.workspaceId === "string" ? detail.workspaceId : "") ||
        "";
      const resolvedCwd = typeof detail?.cwd === "string" ? detail.cwd : "";
      const resolvedWorkspaceName =
        input.workspaceName || (resolvedCwd ? path.basename(resolvedCwd) : resolvedWorkspaceId) || "workspace";
      const resolvedTaskTitle =
        input.taskTitle ||
        (typeof detail?.title === "string" && detail.title.trim() ? detail.title.trim() : "") ||
        `Task ${input.agentId.slice(0, 7)}`;
      const resolvedProvider =
        input.provider ||
        (typeof detail?.provider === "string" && detail.provider
          ? typeof detail?.model === "string" && detail.model
            ? `${detail.provider}/${detail.model}`
            : detail.provider
          : "");

      const isActiveNow =
        rawStatus === "running" ||
        rawStatus === "initializing" ||
        rawStatus === "waiting" ||
        pendingPermissions > 0 ||
        (requiresAttention && attentionReason === "permission") ||
        Number(detail?.activeSubagentCount ?? 0) > 0 ||
        Number(detail?.backgroundWorkCount ?? 0) > 0 ||
        hasPendingSubagentCallback(
          typeof detail?.updatedAt === "string" ? detail.updatedAt : null,
          typeof detail?.latestSubagentUpdatedAt === "string"
            ? detail.latestSubagentUpdatedAt
            : null,
        );

      workerMonitor.markHandedOff(input.hostId, input.agentId, {
        promptPrefix: latestUser,
        lastUserMessageAt:
          typeof detail?.lastUserMessageAt === "string" ? detail.lastUserMessageAt : null,
      });
      workerMonitor.markInspected(input.hostId, input.agentId);
      workerMonitor.clearDirectActivity(input.hostId, input.agentId);

      const handoffProjectName = await resolveProjectNameForWorker(paseo, bridge, settings, {
        hostId: input.hostId,
        workspaceId: resolvedWorkspaceId,
        cwd: resolvedCwd,
      }).catch(() => null);
      const routedHandoffThread = await resolveCommanderThreadForProject(
        paseo,
        settings,
        handoffProjectName,
        botAgentId,
      ).catch(() => null);
      const targetBotAgentId = routedHandoffThread?.agentId || botAgentId;

      if (isActiveNow) {
        if (isLocal) {
          workerMonitor.markLocalBotTurn(input.agentId, targetBotAgentId, {
            localHostId: input.hostId,
            dispatchedPrompt: latestUser ?? null,
          });
        } else {
          workerMonitor.track({
            hostId: input.hostId,
            hostLabel,
            workspaceId: resolvedWorkspaceId,
            workspaceName: resolvedWorkspaceName,
            projectName: handoffProjectName,
            agentId: input.agentId,
            botAgentId: targetBotAgentId,
            taskTitle: resolvedTaskTitle,
            provider: resolvedProvider,
            observedRunning: true,
            dispatchedPrompt: latestUser ?? null,
          });
        }
        return { ok: true, managed: true, mode: "watching_live" as const };
      }

      // Session is currently idle/error: wake Personal Bot once to ingest latest progress,
      // update PROJECTS.md, and confirm takeover concisely.
      const workerLink = `[${resolvedTaskTitle}](paseo://agent/${input.hostId}/${input.agentId})`;
      const handoffPrompt = [
        `[Session Handed Off by User · Takeover] ${resolvedTaskTitle}`,
        `- Location: ${hostLabel} / ${resolvedWorkspaceName} (hostId: ${input.hostId}, workspaceId: ${resolvedWorkspaceId})`,
        `- Worker Agent ID: ${input.agentId}${resolvedProvider ? ` · Provider: ${resolvedProvider}` : ""}`,
        `- Clickable Worker Link: ${workerLink}`,
        latestAssistant ? `- Latest Worker Output:\n${latestAssistant.slice(0, 700)}` : null,
        "",
        "Instructions:",
        `1. The user explicitly handed this session back to ${settings.botName || "Vesper"}. Inspect live tail via personal_bot_inspect_worker if the snippet above is incomplete, silently sync the latest progress into PROJECTS.md via personal_bot_projects_update, and confirm takeover in 2–3 crisp lines in the user's language linking ${workerLink} (bottom-line current state + whether any call is needed).`,
      ]
        .filter((line): line is string => Boolean(line))
        .join("\n");

      const botSnap = await paseo.agents.ref(targetBotAgentId).refresh().catch(() => null);
      if (isCommanderBusyStatus(botSnap?.agent?.status)) {
        void waker.enqueueIdleAction(
          paseo,
          targetBotAgentId,
          async (resolvedId) => {
            await paseo.agents.ref(resolvedId).send(handoffPrompt);
          },
          settings,
        );
      } else {
        await paseo.agents.ref(targetBotAgentId).send(handoffPrompt);
      }
      return { ok: true, managed: true, mode: "synced_idle" as const };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(releaseSessionRpc, async ({ hostId, agentId }, { paseo }) => {
    workerMonitor.attachPaseo(paseo);
    workerMonitor.releaseSession(hostId, agentId);
    return { ok: true, managed: false };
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
