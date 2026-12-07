import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  archiveWorkspaceRpc,
  BOT_DISPATCHED_BY_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  BOT_TASK_TITLE_LABEL,
  DEFAULT_PERSONAL_BOT_SETTINGS,
  ensureBotRpc,
  getHubStateRpc,
  personalBotSettings,
  sendToBotRpc,
  type DispatchCardStatus,
  type PersonalBotSettings,
} from "./shared/contracts";
import {
  appendDispatchCard,
  buildHubState,
  ensureCommanderBot,
} from "./server/bot-manager";
import {
  buildPersonalBotSystemPrompt,
  createPersonalBotTools,
} from "./server/bot-tools";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(personalBotSettings);
  const cleanups: Array<() => void> = [];

  async function readSettings(): Promise<PersonalBotSettings> {
    const state = await settingsHandle.read();
    return state.status === "ready" ? state.values : DEFAULT_PERSONAL_BOT_SETTINGS;
  }

  const commanderTools = createPersonalBotTools(readSettings);

  // Inject Personal Bot persona + orchestration tools ONLY into the commander agent.
  cleanups.push(
    server.addHook("agent.open.before", async ({ request }) => {
      if (request.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER) {
        return;
      }
      const settings = await readSettings();
      const prompt = buildPersonalBotSystemPrompt(settings);
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
        tools: [...request.tools, ...commanderTools],
      };
    }),
  );

  // Automatically report dispatched worker turn completions/failures back to Personal Bot.
  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      const settings = await readSettings();
      if (!settings.autoReportWorkers && !settings.notifyOnWorkerEvent) return;

      const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
      const snapshot = refreshed?.agent;
      const botAgentId = snapshot?.labels?.[BOT_DISPATCHED_BY_LABEL];
      if (!botAgentId) return;

      const taskTitle =
        snapshot?.labels?.[BOT_TASK_TITLE_LABEL] ||
        agent.title ||
        `Task ${agent.id.slice(0, 7)}`;
      const workspaceId = agent.workspaceId ?? "";
      const workspaceName = path.basename(agent.cwd) || workspaceId;

      const status: DispatchCardStatus =
        outcome.kind === "failed"
          ? "failed"
          : outcome.kind === "completed"
            ? "idle"
            : "idle";

      const summary =
        outcome.kind === "failed"
          ? outcome.error.message
          : outcome.kind === "canceled"
            ? outcome.reason
            : undefined;

      if (settings.autoReportWorkers) {
        await appendDispatchCard(paseo, botAgentId, {
          taskTitle,
          workspaceId,
          workspaceName,
          agentId: agent.id,
          status,
          summary,
          provider: snapshot?.model ? `${snapshot.provider}/${snapshot.model}` : agent.provider,
        });
      }

      if (settings.notifyOnWorkerEvent) {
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
    }),
  );

  // Report permission requests on dispatched workers immediately.
  cleanups.push(
    server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
      const settings = await readSettings();
      if (!settings.autoReportWorkers && !settings.notifyOnWorkerEvent) return;

      const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
      const snapshot = refreshed?.agent;
      const botAgentId = snapshot?.labels?.[BOT_DISPATCHED_BY_LABEL];
      if (!botAgentId) return;

      const taskTitle =
        snapshot?.labels?.[BOT_TASK_TITLE_LABEL] ||
        agent.title ||
        `Task ${agent.id.slice(0, 7)}`;
      const workspaceId = agent.workspaceId ?? "";
      const workspaceName = path.basename(agent.cwd) || workspaceId;

      if (settings.autoReportWorkers) {
        await appendDispatchCard(paseo, botAgentId, {
          taskTitle,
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
    }),
  );

  server.handle(getHubStateRpc, async (_input, { paseo }) => {
    const settings = await readSettings();
    return buildHubState(paseo, settings);
  });

  server.handle(ensureBotRpc, async (_input, { paseo }) => {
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

  server.handle(sendToBotRpc, async ({ prompt }, { paseo }) => {
    try {
      const settings = await readSettings();
      const bot = await ensureCommanderBot(paseo, settings);
      void paseo.agents.ref(bot.agentId).send(prompt).catch(() => undefined);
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

  server.handle(archiveWorkspaceRpc, async ({ workspaceId }, { paseo }) => {
    try {
      const res = await paseo.workspaces.archive(workspaceId);
      if (res.error) return { ok: false, error: res.error };
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
