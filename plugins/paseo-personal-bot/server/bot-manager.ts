import crypto from "node:crypto";
import { mkdir, access, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
import {
  BOT_DISPATCHED_BY_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_LABEL,
  BOT_TASK_TITLE_LABEL,
  PERSONAL_BOT_CARD_KIND,
  type DispatchCardData,
  type DispatchCardStatus,
  type HubProjectItem,
  type HubWorkerItem,
  type HubWorkspaceItem,
  type PersonalBotSettings,
} from "../shared/contracts";

export function resolveBotDirectory(settings: PersonalBotSettings): string {
  const custom = settings.botDirectory.trim();
  if (custom) {
    return custom.startsWith("~")
      ? path.join(os.homedir(), custom.slice(1))
      : path.resolve(custom);
  }
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "personal-bot");
}

async function ensureDirectoryWithReadme(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const readmePath = path.join(dir, "README.md");
  try {
    await access(readmePath);
  } catch {
    await writeFile(
      readmePath,
      "# Personal Bot Home\n\nWorkspace home for Paseo Personal Bot notes and orchestration state.\n",
      "utf8",
    );
  }
}

export function mapAgentStatusToCardStatus(agent: PaseoAgent): DispatchCardStatus {
  if (agent.archivedAt) return "archived";
  if (agent.requiresAttention && agent.attentionReason === "permission") {
    return "needs_input";
  }
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "error") return "failed";
  return "idle";
}

export async function listAvailableProviders(
  paseo: PaseoApi,
): Promise<Array<{ id: string; label: string }>> {
  try {
    const snap = await paseo.providers.snapshot();
    const list = (snap.entries ?? [])
      .filter((p) => p.enabled !== false)
      .map((p) => ({
        id: p.provider,
        label: p.provider,
      }));
    if (list.length > 0) return list;
  } catch {
    // Fallback below
  }
  return [
    { id: "pi", label: "Pi" },
    { id: "claude", label: "Claude" },
    { id: "codex", label: "Codex" },
    { id: "opencode", label: "OpenCode" },
  ];
}

export async function resolvePreferredProvider(
  paseo: PaseoApi,
  configured: string,
): Promise<string> {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;

  // Prefer the most recently active non-archived agent's provider/model if available.
  try {
    const recent = await paseo.agents.list({ scope: "active" });
    const sorted = [...recent.entries]
      .filter((e) => !e.agent.archivedAt && e.agent.provider)
      .sort((a, b) => Date.parse(b.agent.updatedAt) - Date.parse(a.agent.updatedAt));
    const latest = sorted[0]?.agent;
    if (latest) {
      return latest.model ? `${latest.provider}/${latest.model}` : latest.provider;
    }
  } catch {
    // Fallback to provider snapshot
  }

  const providers = await listAvailableProviders(paseo);
  return providers[0]?.id ?? "claude";
}

export async function findCommanderAgent(paseo: PaseoApi): Promise<PaseoAgent | null> {
  const list = await paseo.agents.list({ scope: "active" });
  const commanders = list.entries
    .map((entry) => entry.agent)
    .filter(
      (agent) =>
        !agent.archivedAt &&
        agent.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER,
    )
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  return commanders[0] ?? null;
}

export async function ensureCommanderBot(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
): Promise<{ workspaceId: string; agentId: string; created: boolean }> {
  const existing = await findCommanderAgent(paseo);
  if (existing && existing.workspaceId) {
    return {
      workspaceId: existing.workspaceId,
      agentId: existing.id,
      created: false,
    };
  }

  const botDir = resolveBotDirectory(settings);
  await ensureDirectoryWithReadme(botDir);

  const workspace = await paseo.workspaces.open(botDir);
  try {
    await workspace.setTitle(settings.botName || "Personal Bot");
  } catch {
    // Title is best-effort
  }

  const provider = await resolvePreferredProvider(paseo, settings.provider);
  const agent = await workspace.agents.create({
    config: { provider },
    title: settings.botName || "Personal Bot",
    labels: {
      [BOT_ROLE_LABEL]: BOT_ROLE_COMMANDER,
    },
  });

  return {
    workspaceId: workspace.id,
    agentId: agent.id,
    created: true,
  };
}

export async function appendDispatchCard(
  paseo: PaseoApi,
  botAgentId: string,
  card: DispatchCardData,
): Promise<void> {
  try {
    await paseo.agents.ref(botAgentId).timeline.append({
      type: "plugin",
      id: `pb-card-${crypto.randomUUID()}`,
      kind: PERSONAL_BOT_CARD_KIND,
      version: 1,
      data: card,
    });
  } catch {
    // Ignore if bot agent is unavailable
  }
}

export async function dispatchWorkerTask(input: {
  paseo: PaseoApi;
  settings: PersonalBotSettings;
  botAgentId: string;
  projectPathOrId: string;
  taskTitle: string;
  prompt: string;
  providerOverride?: string;
}): Promise<{
  workspaceId: string;
  workspaceName: string;
  agentId: string;
  provider: string;
}> {
  const { paseo, settings, botAgentId, projectPathOrId, taskTitle, prompt, providerOverride } = input;

  // Match either an existing project ID/name or a filesystem path
  let targetDir = projectPathOrId.trim();
  let projectName = path.basename(targetDir) || targetDir;

  try {
    const projectList = await paseo.projects.list();
    const matched = projectList.projects.find(
      (p) =>
        p.projectId === targetDir ||
        p.projectDisplayName.toLowerCase() === targetDir.toLowerCase() ||
        p.projectRootPath === targetDir,
    );
    if (matched) {
      targetDir = matched.projectRootPath;
      projectName = matched.projectDisplayName;
    }
  } catch {
    // Proceed with direct path
  }

  if (targetDir.startsWith("~")) {
    targetDir = path.join(os.homedir(), targetDir.slice(1));
  }

  const workspace = await paseo.workspaces.open(targetDir);
  const workspaceName = workspace.name || projectName;
  const provider = await resolvePreferredProvider(
    paseo,
    providerOverride?.trim() || settings.workerProvider || settings.provider,
  );

  const worker = await workspace.agents.create({
    config: { provider },
    title: taskTitle,
    labels: {
      [BOT_DISPATCHED_BY_LABEL]: botAgentId,
      [BOT_TASK_TITLE_LABEL]: taskTitle.slice(0, 120),
    },
  });

  // Fire off the worker prompt asynchronously
  void worker.send(prompt).catch(() => undefined);

  // Immediately append an Alma-style clickable dispatch card into the Personal Bot's timeline
  await appendDispatchCard(paseo, botAgentId, {
    taskTitle,
    workspaceId: workspace.id,
    workspaceName,
    agentId: worker.id,
    status: "running",
    provider,
  });

  return {
    workspaceId: workspace.id,
    workspaceName,
    agentId: worker.id,
    provider,
  };
}

export async function buildHubState(
  paseo: PaseoApi,
  settings: PersonalBotSettings,
): Promise<{
  bot: {
    workspaceId: string;
    agentId: string;
    status: string;
    provider: string;
    title: string;
  } | null;
  summary: {
    running: number;
    attention: number;
    idle: number;
    stale: number;
    totalWorkspaces: number;
    totalAgents: number;
  };
  dispatchedWorkers: HubWorkerItem[];
  workspaces: HubWorkspaceItem[];
  projects: HubProjectItem[];
  availableProviders: Array<{ id: string; label: string }>;
}> {
  const [wsResult, agentResult, projectResult, availableProviders] = await Promise.all([
    paseo.workspaces.list(),
    paseo.agents.list({ scope: "active" }),
    paseo.projects.list().catch(() => ({ projects: [] })),
    listAvailableProviders(paseo),
  ]);

  const activeAgents = agentResult.entries
    .map((e) => e.agent)
    .filter((a) => !a.archivedAt && !a.background);

  const botAgent =
    activeAgents
      .filter((a) => a.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null;

  const wsNameById = new Map<string, string>();
  for (const ws of wsResult.entries) {
    wsNameById.set(ws.id, ws.title || ws.projectDisplayName || path.basename(ws.workspaceDirectory));
  }

  const agentsByWorkspace = new Map<string, PaseoAgent[]>();
  let running = 0;
  let attention = 0;
  let idle = 0;

  for (const agent of activeAgents) {
    if (agent.workspaceId) {
      const list = agentsByWorkspace.get(agent.workspaceId) ?? [];
      list.push(agent);
      agentsByWorkspace.set(agent.workspaceId, list);
    }
    if (agent.id === botAgent?.id) continue;
    if (agent.status === "running" || agent.status === "initializing") {
      running++;
    } else if (agent.requiresAttention) {
      attention++;
    } else {
      idle++;
    }
  }

  const nowMs = Date.now();
  const staleThresholdMs = Math.max(1, settings.staleWorkspaceHours) * 3_600_000;
  let staleCount = 0;

  const workspaces: HubWorkspaceItem[] = wsResult.entries
    .filter((ws) => ws.id !== botAgent?.workspaceId)
    .map((ws) => {
      const wsAgents = (agentsByWorkspace.get(ws.id) ?? []).sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );
      const runningCount = wsAgents.filter(
        (a) => a.status === "running" || a.status === "initializing",
      ).length;
      const attentionCount = wsAgents.filter((a) => Boolean(a.requiresAttention)).length;
      const lastActivityAt = wsAgents[0]?.updatedAt ?? null;
      const ageMs = lastActivityAt ? nowMs - Date.parse(lastActivityAt) : staleThresholdMs + 1;
      const isStale = runningCount === 0 && attentionCount === 0 && ageMs >= staleThresholdMs;
      if (isStale) staleCount++;

      return {
        id: ws.id,
        projectId: ws.projectId,
        projectName: ws.projectDisplayName,
        title: ws.title || ws.projectDisplayName || path.basename(ws.workspaceDirectory),
        directory: ws.workspaceDirectory,
        status: ws.status,
        agentCount: wsAgents.length,
        runningCount,
        attentionCount,
        primaryAgentId: wsAgents[0]?.id ?? null,
        lastActivityAt,
        isStale,
      };
    })
    .sort((a, b) => {
      if (a.attentionCount !== b.attentionCount) return b.attentionCount - a.attentionCount;
      if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount;
      const ta = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
      const tb = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
      return tb - ta;
    });

  const dispatchedWorkers: HubWorkerItem[] = activeAgents
    .filter((a) => Boolean(a.labels?.[BOT_DISPATCHED_BY_LABEL]) && Boolean(a.workspaceId))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 20)
    .map((a) => ({
      agentId: a.id,
      workspaceId: a.workspaceId!,
      workspaceName: wsNameById.get(a.workspaceId!) ?? path.basename(a.cwd),
      taskTitle: a.labels?.[BOT_TASK_TITLE_LABEL] || a.title || `Task ${a.id.slice(0, 7)}`,
      provider: a.model ? `${a.provider}/${a.model}` : a.provider,
      status: mapAgentStatusToCardStatus(a),
      updatedAt: a.updatedAt,
    }));

  const projects: HubProjectItem[] = (projectResult.projects ?? []).map((p) => ({
    id: p.projectId,
    displayName: p.projectDisplayName,
    rootPath: p.projectRootPath,
  }));

  return {
    bot:
      botAgent && botAgent.workspaceId
        ? {
            workspaceId: botAgent.workspaceId,
            agentId: botAgent.id,
            status: botAgent.status,
            provider: botAgent.model ? `${botAgent.provider}/${botAgent.model}` : botAgent.provider,
            title: botAgent.title || settings.botName || "Personal Bot",
          }
        : null,
    summary: {
      running,
      attention,
      idle,
      stale: staleCount,
      totalWorkspaces: workspaces.length,
      totalAgents: Math.max(0, activeAgents.length - (botAgent ? 1 : 0)),
    },
    dispatchedWorkers,
    workspaces,
    projects,
    availableProviders,
  };
}
