import {
  getPaseoClient,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import {
  BOT_DISPATCHED_BY_LABEL,
  BOT_RISK_LEVEL_LABEL,
  BOT_ROLE_COMMANDER,
  BOT_ROLE_HOUSEKEEPER,
  BOT_ROLE_LABEL,
  BOT_TASK_TITLE_LABEL,
  getDelegatedParentAgentId,
  hasPendingSubagentCallback,
  hostBridgeReplyRpc,
  isDelegatedSubagent,
  type BridgeCommand,
  type DispatchCardStatus,
  type HubProjectItem,
  type HubWorkerItem,
  type HubWorkspaceItem,
  type TaskRiskLevel,
  type WorkerPermissionPolicy,
  type WorkspaceIsolationMode,
  type WorktreeAction,
} from "../shared/contracts";
import { isStructuredQuestionPermission } from "../shared/question-form";
import {
  buildReadOnlyToolPolicy,
  extractProviderId,
  pickReadOnlyModeId,
  pickWorkerModeId,
  shouldCreateWorktreeForDispatch,
} from "../shared/worker-mode";

function basenameLike(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function toWorktreeSlugLike(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || `task-${Date.now().toString(36).slice(-5)}`;
}

function mapStatus(agent: {
  archivedAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  pendingPermissions?: readonly unknown[] | null;
  status: string;
}): DispatchCardStatus {
  if (agent.archivedAt) return "archived";
  if (
    (agent.pendingPermissions?.length ?? 0) > 0 ||
    (agent.requiresAttention && agent.attentionReason === "permission")
  ) {
    return "needs_input";
  }
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "error") return "failed";
  return "idle";
}

async function resolveProviderForRemote(
  api: ReturnType<typeof getPaseoClient>,
  configured: string,
): Promise<string> {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;
  try {
    const recent = await api.agents.list({ scope: "active" });
    const sorted = [...recent.entries]
      .filter((e) => !e.agent.archivedAt && e.agent.provider)
      .sort((a, b) => Date.parse(b.agent.updatedAt) - Date.parse(a.agent.updatedAt));
    const latest = sorted[0]?.agent;
    if (latest) {
      return latest.model ? `${latest.provider}/${latest.model}` : latest.provider;
    }
  } catch {
    // Fallback
  }
  try {
    const snap = await api.providers.snapshot();
    const first = (snap.entries ?? []).find((p) => p.enabled !== false);
    if (first) return first.provider;
  } catch {
    // Fallback
  }
  return "claude";
}

async function executeBridgeAction(cmd: BridgeCommand): Promise<unknown> {
  const api = getPaseoClient(cmd.serverId);
  const p = cmd.payload;

  if (cmd.action === "collect-host") {
    const hostLabel = typeof p.hostLabel === "string" ? p.hostLabel : cmd.serverId;
    const staleWorkspaceHours =
      typeof p.staleWorkspaceHours === "number" ? p.staleWorkspaceHours : 24;

    const [wsResult, agentResult, projectResult] = await Promise.all([
      api.workspaces.list(),
      api.agents.list({ scope: "active", includeBackground: true } as Parameters<
        typeof api.agents.list
      >[0]),
      api.projects.list().catch(() => ({ projects: [] })),
    ]);

    const nowMs = Date.now();
    const activeChildrenByParent = new Map<string, number>();
    const latestChildUpdatedAtByParent = new Map<string, string>();
    for (const entry of agentResult.entries) {
      const a = entry.agent;
      if (a.archivedAt) continue;
      const parentId = getDelegatedParentAgentId(a);
      if (!parentId) continue;
      if (a.updatedAt) {
        const prev = latestChildUpdatedAtByParent.get(parentId);
        if (!prev || Date.parse(a.updatedAt) > Date.parse(prev)) {
          latestChildUpdatedAtByParent.set(parentId, a.updatedAt);
        }
      }
      const childBusy =
        a.status === "running" ||
        a.status === "initializing" ||
        (a.pendingPermissions?.length ?? 0) > 0;
      if (childBusy) {
        activeChildrenByParent.set(parentId, (activeChildrenByParent.get(parentId) ?? 0) + 1);
      }
    }

    const activeAgents = agentResult.entries
      .map((e) => e.agent)
      .filter(
        (a) =>
          !a.archivedAt &&
          !a.background &&
          a.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_COMMANDER &&
          a.labels?.[BOT_ROLE_LABEL] !== BOT_ROLE_HOUSEKEEPER &&
          !isDelegatedSubagent(a),
      );

    const isAgentEffectivelyRunning = (a: (typeof activeAgents)[number]): boolean =>
      a.status === "running" ||
      a.status === "initializing" ||
      (a.status !== "error" &&
        ((activeChildrenByParent.get(a.id) ?? 0) > 0 ||
          (a.backgroundWork?.count ?? 0) > 0 ||
          hasPendingSubagentCallback(a.updatedAt, latestChildUpdatedAtByParent.get(a.id), nowMs)));

    const effectiveStatus = (a: (typeof activeAgents)[number]): DispatchCardStatus => {
      const base = mapStatus(a);
      if (base === "needs_input" || base === "failed" || base === "archived") return base;
      return isAgentEffectivelyRunning(a) ? "running" : base;
    };

    const wsNameById = new Map<string, string>();
    const wsProjectById = new Map<string, string>();
    for (const ws of wsResult.entries) {
      wsNameById.set(
        ws.id,
        ws.title || ws.projectDisplayName || basenameLike(ws.workspaceDirectory),
      );
      if (ws.projectDisplayName) {
        wsProjectById.set(ws.id, ws.projectDisplayName);
      }
    }

    const agentsByWorkspace = new Map<string, typeof activeAgents>();
    let running = 0;
    let attention = 0;
    let idle = 0;

    for (const agent of activeAgents) {
      if (agent.workspaceId) {
        const list = agentsByWorkspace.get(agent.workspaceId) ?? [];
        list.push(agent);
        agentsByWorkspace.set(agent.workspaceId, list);
      }
      if (isAgentEffectivelyRunning(agent)) running++;
      else if (agent.requiresAttention) attention++;
      else idle++;
    }

    const staleThresholdMs = Math.max(1, staleWorkspaceHours) * 3_600_000;
    let stale = 0;

    const workspaces: HubWorkspaceItem[] = wsResult.entries.map((ws) => {
      const wsAgents = (agentsByWorkspace.get(ws.id) ?? []).sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );
      const runningCount = wsAgents.filter((a) => isAgentEffectivelyRunning(a)).length;
      const attentionCount = wsAgents.filter((a) => Boolean(a.requiresAttention)).length;
      const lastActivityAt = wsAgents[0]?.updatedAt ?? null;
      const ageMs = lastActivityAt ? nowMs - Date.parse(lastActivityAt) : staleThresholdMs + 1;
      const isStale = runningCount === 0 && attentionCount === 0 && ageMs >= staleThresholdMs;
      if (isStale) stale++;

      return {
        hostId: cmd.serverId,
        hostLabel,
        id: ws.id,
        projectId: ws.projectId,
        projectName: ws.projectDisplayName,
        title: ws.title || ws.projectDisplayName || basenameLike(ws.workspaceDirectory),
        directory: ws.workspaceDirectory,
        status: ws.status,
        agentCount: wsAgents.length,
        runningCount,
        attentionCount,
        primaryAgentId: wsAgents[0]?.id ?? null,
        lastActivityAt,
        isStale,
        agents: wsAgents.map((a) => {
          const isRunning = isAgentEffectivelyRunning(a);
          const aAgeMs = a.updatedAt ? nowMs - Date.parse(a.updatedAt) : staleThresholdMs + 1;
          return {
            agentId: a.id,
            title: a.labels?.[BOT_TASK_TITLE_LABEL] || a.title || `Agent ${a.id.slice(0, 7)}`,
            provider: a.model ? `${a.provider}/${a.model}` : a.provider,
            status: effectiveStatus(a),
            updatedAt: a.updatedAt,
            lastUserMessageAt:
              (a as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
            isDispatched: Boolean(a.labels?.[BOT_DISPATCHED_BY_LABEL]),
            isStale: !isRunning && !a.requiresAttention && aAgeMs >= staleThresholdMs,
          };
        }),
      };
    });

    const dispatchedWorkers: HubWorkerItem[] = activeAgents
      .filter((a) => Boolean(a.labels?.[BOT_DISPATCHED_BY_LABEL]) && Boolean(a.workspaceId))
      .map((a) => ({
        hostId: cmd.serverId,
        hostLabel,
        agentId: a.id,
        workspaceId: a.workspaceId!,
        workspaceName: wsNameById.get(a.workspaceId!) ?? basenameLike(a.cwd),
        projectName: wsProjectById.get(a.workspaceId!) ?? null,
        botAgentId: a.labels?.[BOT_DISPATCHED_BY_LABEL] ?? null,
        taskTitle: a.labels?.[BOT_TASK_TITLE_LABEL] || a.title || `Task ${a.id.slice(0, 7)}`,
        provider: a.model ? `${a.provider}/${a.model}` : a.provider,
        status: effectiveStatus(a),
        updatedAt: a.updatedAt,
        lastUserMessageAt:
          (a as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
      }));

    const projects: HubProjectItem[] = (projectResult.projects ?? []).map((proj) => ({
      hostId: cmd.serverId,
      hostLabel,
      id: proj.projectId,
      displayName: proj.projectDisplayName,
      rootPath: proj.projectRootPath,
    }));

    return {
      running,
      attention,
      idle,
      stale,
      totalAgents: activeAgents.length,
      workspaces,
      dispatchedWorkers,
      projects,
    };
  }

  if (cmd.action === "dispatch-worker") {
    const botAgentId = String(p.botAgentId ?? "");
    const workspaceId = typeof p.workspaceId === "string" ? p.workspaceId.trim() : "";
    const projectPathOrId = String(p.projectPathOrId ?? "").trim();
    const taskTitle = String(p.taskTitle ?? "Worker Task");
    const prompt = String(p.prompt ?? "");
    const providerOverride = typeof p.providerOverride === "string" ? p.providerOverride : "";

    const isolation: WorkspaceIsolationMode =
      p.isolation === "worktree" || p.isolation === "directory" ? p.isolation : "auto";
    const worktreeAction: WorktreeAction =
      p.worktreeAction === "checkout" ? "checkout" : "branch-off";
    const baseBranch = typeof p.baseBranch === "string" ? p.baseBranch.trim() : "";
    const branchName = typeof p.branchName === "string" ? p.branchName.trim() : "";
    const riskLevelEarly: TaskRiskLevel =
      p.riskLevel === "low" || p.riskLevel === "high" ? p.riskLevel : "medium";
    const readOnly = Boolean(p.readOnly);

    let workspace: Awaited<ReturnType<typeof api.workspaces.open>>;
    let workspaceName: string;
    let workspaceDirectory: string | undefined;
    let worktreeCreated = false;
    let resolvedBranchName: string | undefined = branchName || undefined;

    if (workspaceId) {
      const ref = api.workspaces.ref(workspaceId);
      const snap = await ref.refresh().catch(() => null);
      workspace = ref;
      workspaceDirectory = snap?.workspaceDirectory ?? undefined;
      workspaceName =
        snap?.title ||
        snap?.projectDisplayName ||
        ref.name ||
        (snap?.workspaceDirectory ? basenameLike(snap.workspaceDirectory) : workspaceId);
    } else {
      let targetDir = projectPathOrId;
      let projectName = basenameLike(targetDir) || targetDir;
      let matchedProjectId: string | undefined;

      try {
        const projectList = await api.projects.list();
        const matched = projectList.projects.find(
          (proj) =>
            proj.projectId === targetDir ||
            proj.projectDisplayName.toLowerCase() === targetDir.toLowerCase() ||
            proj.projectRootPath === targetDir,
        );
        if (matched) {
          targetDir = matched.projectRootPath;
          projectName = matched.projectDisplayName;
          matchedProjectId = matched.projectId;
        }
      } catch {
        // Proceed with path
      }

      const shouldCreateWorktree = shouldCreateWorktreeForDispatch({
        isolation,
        riskLevel: riskLevelEarly,
        readOnly,
        branchName,
        baseBranch,
      });

      if (shouldCreateWorktree) {
        const slug = toWorktreeSlugLike(branchName || taskTitle);
        try {
          workspace = await api.workspaces.create({
            title: taskTitle.slice(0, 64),
            source: {
              kind: "worktree",
              cwd: targetDir,
              ...(matchedProjectId ? { projectId: matchedProjectId } : {}),
              action: worktreeAction,
              ...(baseBranch ? { baseBranch } : {}),
              ...(branchName
                ? worktreeAction === "checkout"
                  ? { refName: branchName }
                  : { branchName }
                : {}),
              worktreeSlug: slug,
            },
          });
          const snap = await workspace.refresh().catch(() => null);
          workspaceDirectory = snap?.workspaceDirectory ?? undefined;
          workspaceName = snap?.title || workspace.name || `${projectName} · ${slug}`;
          const snapBranch =
            snap && "branch" in snap && typeof snap.branch === "string" && snap.branch.trim()
              ? snap.branch.trim()
              : undefined;
          if (snapBranch) resolvedBranchName = snapBranch;
          worktreeCreated = true;
        } catch (err) {
          if (isolation === "worktree") throw err;
          workspace = await api.workspaces.open(targetDir);
          workspaceDirectory = targetDir;
          workspaceName = workspace.name || projectName;
        }
      } else {
        workspace = await api.workspaces.open(targetDir);
        workspaceDirectory = targetDir;
        workspaceName = workspace.name || projectName;
      }
    }
    const provider = await resolveProviderForRemote(api, providerOverride);
    const permissionPolicy: WorkerPermissionPolicy =
      p.workerPermissionMode === "full" ||
      p.workerPermissionMode === "default" ||
      p.workerPermissionMode === "auto"
        ? p.workerPermissionMode
        : "auto";
    const modeIdOverride = typeof p.modeIdOverride === "string" ? p.modeIdOverride.trim() : "";

    let modeId: string | undefined = modeIdOverride || undefined;
    if (!modeId && (readOnly || permissionPolicy !== "default")) {
      try {
        const snap = await api.providers.snapshot();
        const providerId = extractProviderId(provider);
        const entry = (snap.entries ?? []).find((e) => e.provider === providerId);
        modeId = readOnly
          ? pickReadOnlyModeId(entry?.modes)
          : pickWorkerModeId(entry?.modes, permissionPolicy);
      } catch {
        // Proceed with provider default
      }
    }

    const riskLevel: TaskRiskLevel =
      p.riskLevel === "low" || p.riskLevel === "high" ? p.riskLevel : "medium";
    const thinkingOptionId =
      typeof p.thinkingOptionId === "string" && p.thinkingOptionId.trim()
        ? p.thinkingOptionId.trim()
        : undefined;
    const toolPolicy = readOnly
      ? buildReadOnlyToolPolicy(typeof p.botName === "string" && p.botName.trim() ? p.botName.trim() : "Vesper")
      : undefined;

    const worker = await workspace.agents.create({
      config: {
        provider,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(modeId ? { modeId } : {}),
        ...(toolPolicy ? { toolPolicy } : {}),
      },
      title: taskTitle,
      labels: {
        [BOT_DISPATCHED_BY_LABEL]: botAgentId,
        [BOT_TASK_TITLE_LABEL]: taskTitle.slice(0, 120),
        [BOT_RISK_LEVEL_LABEL]: riskLevel,
      },
    });

    await worker.send(prompt);

    return {
      workspaceId: workspace.id,
      workspaceName,
      workspaceDirectory,
      worktreeCreated,
      ...(resolvedBranchName ? { branchName: resolvedBranchName } : {}),
      agentId: worker.id,
      provider,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      modeId,
      ...(readOnly ? { readOnly: true } : {}),
    };
  }

  if (cmd.action === "inspect-worker") {
    const agentId = String(p.agentId ?? "");
    const fullText = Boolean(p.fullText);
    const rawMax = fullText
      ? 32_000
      : typeof p.maxChars === "number" && Number.isFinite(p.maxChars)
        ? Math.max(400, Math.min(32_000, Math.floor(p.maxChars)))
        : 8_000;
    const tailLimit =
      typeof p.messageLimit === "number" && Number.isFinite(p.messageLimit)
        ? Math.max(2, Math.min(30, Math.floor(p.messageLimit)))
        : 8;

    const handle = api.agents.ref(agentId);
    const refreshed = await handle.refresh();
    if (!refreshed?.agent) return null;
    const tail = await handle.timeline
      .refetch({ direction: "tail", limit: tailLimit })
      .catch(() => null);

    const filtered = (tail?.entries ?? []).filter(
      (e) => e.item.type === "assistant_message" || e.item.type === "user_message",
    );
    let remainingTotal = 40_000;
    const recentMessages = [...filtered]
      .reverse()
      .map((e, revIdx) => {
        const full = "text" in e.item && typeof e.item.text === "string" ? e.item.text : "";
        const perMsgCap = revIdx === 0 ? rawMax : Math.min(rawMax, 4_000);
        const budget = Math.max(0, Math.min(perMsgCap, remainingTotal));
        const truncated = full.length > budget;
        const sliced = truncated ? full.slice(0, budget) : full;
        remainingTotal = Math.max(0, remainingTotal - sliced.length);
        const omitted = full.length - sliced.length;
        return {
          type: e.item.type,
          text: truncated
            ? `${sliced}\n… [truncated, ${omitted} chars omitted — call personal_bot_inspect_worker with fullText: true or higher maxChars]`
            : sliced,
          ...(truncated ? { tailText: full.slice(-280) } : {}),
          totalChars: full.length,
          truncated,
        };
      })
      .reverse();

    let activeSubagentCount = 0;
    let latestSubagentUpdatedAt: string | null = null;
    try {
      const activeList = await api.agents.list({
        scope: "active",
        includeBackground: true,
      } as Parameters<typeof api.agents.list>[0]);
      for (const entry of activeList.entries) {
        const child = entry.agent;
        if (child.archivedAt || child.id === refreshed.agent.id) continue;
        if (getDelegatedParentAgentId(child) !== refreshed.agent.id) continue;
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
          activeSubagentCount++;
        }
      }
    } catch {
      // Best-effort subagent activity count
    }

    const pendingList = refreshed.agent.pendingPermissions ?? [];
    const hasQuestionPermission = pendingList.some((p) => isStructuredQuestionPermission(p));
    const allPendingAreQuestions =
      pendingList.length > 0 && pendingList.every((p) => isStructuredQuestionPermission(p));

    return {
      agentId: refreshed.agent.id,
      workspaceId: refreshed.agent.workspaceId ?? null,
      cwd: refreshed.agent.cwd ?? null,
      provider: refreshed.agent.provider ?? null,
      model: refreshed.agent.model ?? null,
      labels: refreshed.agent.labels ?? {},
      archivedAt: refreshed.agent.archivedAt ?? null,
      title: refreshed.agent.title,
      status: refreshed.agent.status,
      requiresAttention: refreshed.agent.requiresAttention,
      attentionReason: refreshed.agent.attentionReason,
      pendingPermissions: pendingList.length,
      hasQuestionPermission,
      allPendingAreQuestions,
      backgroundWorkCount: refreshed.agent.backgroundWork?.count ?? 0,
      activeSubagentCount,
      latestSubagentUpdatedAt,
      updatedAt: refreshed.agent.updatedAt,
      lastUserMessageAt:
        (refreshed.agent as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
      recentMessages,
    };
  }

  if (cmd.action === "message-worker") {
    const agentId = String(p.agentId ?? "");
    const prompt = String(p.prompt ?? "");
    await api.agents.ref(agentId).send(prompt);
    return { sent: true };
  }

  if (cmd.action === "approve-worker") {
    const agentId = String(p.agentId ?? "");
    const allow = Boolean(p.allow);
    const message = typeof p.message === "string" ? p.message : undefined;
    const handle = api.agents.ref(agentId);
    const snap = await handle.refresh();
    const pending = snap?.agent?.pendingPermissions ?? [];
    let responded = 0;
    let skippedQuestions = 0;
    for (const perm of pending) {
      if (isStructuredQuestionPermission(perm)) {
        skippedQuestions++;
        continue;
      }
      await handle.respondToPermission({
        requestId: perm.id,
        response: allow
          ? { behavior: "allow" }
          : {
              behavior: "deny",
              interrupt: false,
              message: message || "Denied by Vesper.",
            },
      });
      responded++;
    }
    return { approved: responded, skippedQuestions };
  }

  if (cmd.action === "archive-agent") {
    const agentId = String(p.agentId ?? "");
    const autonomous = p.autonomous === true;
    const force = autonomous ? false : p.force === true;
    const cascadeEmptyWorkspace = p.archiveEmptyWorkspace !== false;
    const refreshed = await api.agents.ref(agentId).refresh().catch(() => null);
    const snap = refreshed?.agent;
    const workspaceId = snap?.workspaceId ?? null;
    let alreadyArchived = false;
    if (snap) {
      if (
        snap.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER ||
        snap.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER
      ) {
        return { archived: false, error: "Refusing to archive Vesper internal system session via archive_agent." };
      }
      if (snap.archivedAt) {
        alreadyArchived = true;
      } else {
        const rawStatus = String(snap.status ?? "");
        const isActive =
          rawStatus === "running" ||
          rawStatus === "initializing" ||
          rawStatus === "waiting" ||
          (rawStatus !== "error" && (snap.backgroundWork?.count ?? 0) > 0);
        const needsPermission =
          (snap.pendingPermissions?.length ?? 0) > 0 ||
          (Boolean(snap.requiresAttention) && snap.attentionReason === "permission");
        if (autonomous || !force) {
          if (isActive) {
            return {
              archived: false,
              error: "Agent is still running or waiting on background work; refusing to archive.",
            };
          }
          if (needsPermission) {
            return {
              archived: false,
              error: "Agent is waiting for user permission/input; refusing to archive.",
            };
          }
        }
        if (autonomous) {
          if (!snap.labels?.[BOT_DISPATCHED_BY_LABEL]) {
            return {
              archived: false,
              error: "Autonomous archiving is restricted to Vesper-dispatched worker sessions.",
            };
          }
          if (
            rawStatus === "error" ||
            (Boolean(snap.requiresAttention) && snap.attentionReason === "error")
          ) {
            return {
              archived: false,
              error: "Agent is in an error state; refusing to autonomously archive.",
            };
          }
        }
      }
    }
    if (!alreadyArchived) {
      await api.agents.ref(agentId).archive();
    }
    let workspaceArchived = false;
    let archivedWorkspaceId: string | undefined;
    if (cascadeEmptyWorkspace && workspaceId) {
      try {
        const [wsResult, agentResult] = await Promise.all([
          api.workspaces.list(),
          api.agents.list({ scope: "active", includeBackground: true } as Parameters<
            typeof api.agents.list
          >[0]),
        ]);
        const ws = (wsResult.entries ?? []).find((w) => w.id === workspaceId);
        const allAgents = (agentResult.entries ?? []).map((e) => e.agent);
        const hasCommander = allAgents.some(
          (a) =>
            a.workspaceId === workspaceId &&
            !a.archivedAt &&
            (a.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_COMMANDER ||
              a.labels?.[BOT_ROLE_LABEL] === BOT_ROLE_HOUSEKEEPER),
        );
        const remainingInWs = allAgents.filter(
          (a) => a.workspaceId === workspaceId && !a.archivedAt && a.id !== agentId,
        );
        const hasVisibleRemaining = remainingInWs.some(
          (a) => !a.background && !isDelegatedSubagent(a),
        );
        const hasActiveRemaining = remainingInWs.some((a) => {
          const s = String(a.status ?? "");
          return (
            s === "running" ||
            s === "initializing" ||
            s === "waiting" ||
            (a.pendingPermissions?.length ?? 0) > 0 ||
            (s !== "error" && (a.backgroundWork?.count ?? 0) > 0)
          );
        });
        if (ws && !ws.background && !ws.archivingAt && !hasCommander && !hasVisibleRemaining && !hasActiveRemaining) {
          const wsRes = await api.workspaces.archive(workspaceId);
          if (!wsRes.error) {
            workspaceArchived = true;
            archivedWorkspaceId = workspaceId;
          }
        }
      } catch {
        // Best-effort workspace cascade
      }
    }
    return {
      archived: true,
      ...(alreadyArchived ? { alreadyArchived: true } : {}),
      ...(workspaceArchived ? { workspaceArchived: true, archivedWorkspaceId } : {}),
    };
  }

  if (cmd.action === "archive-workspace") {
    const workspaceId = String(p.workspaceId ?? "");
    const res = await api.workspaces.archive(workspaceId);
    return { archivedAt: res.archivedAt, error: res.error };
  }

  throw new Error(`Unsupported bridge action: ${String(cmd.action)}`);
}

export async function handleHostBridgeCommand(
  client: PluginClientContext,
  cmd: BridgeCommand,
): Promise<void> {
  try {
    const data = await executeBridgeAction(cmd);
    await client.rpc(hostBridgeReplyRpc, {
      requestId: cmd.requestId,
      ok: true,
      data,
    });
  } catch (error) {
    await client
      .rpc(hostBridgeReplyRpc, {
        requestId: cmd.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
      .catch(() => undefined);
  }
}
