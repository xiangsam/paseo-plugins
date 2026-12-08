import type {
  PluginAgentCommandContext,
  PluginButtonRegistration,
  PluginClientContext,
  PluginLayoutTab,
  PluginText,
  PluginWorkspaceCommandContext,
} from "@getpaseo/plugin/client";
import {
  handoffToTuiRpc,
  listActiveHandoffsRpc,
  returnToChatRpc,
  syncAgentFromTuiRpc,
  type TuiTarget,
} from "./shared/contracts";
import {
  clearTerminalHandoff,
  getAgentForTerminal,
  resetAllTerminalHandoffs,
  setTerminalHandoff,
  subscribeTerminalHandoffs,
} from "./client/handoff-state";
import { TuiHandoffSettingsScreen } from "./client/settings-screen";
import { messages } from "./client/translations";
import { TuiHandoffPopover } from "./client/tui-popover";

interface WorkspaceController {
  button: PluginButtonRegistration<PluginText>;
  unsubscribeLayout: () => void;
  refreshButton: () => void;
}

export default function contribute(client: PluginClientContext) {
  const msg = messages.message;
  const cleanups: Array<() => void> = [];
  const controllers = new Map<string, WorkspaceController>();
  const busyWorkspaces = new Set<string>();
  const pendingForceConfirm = new Map<
    string,
    { reason: "agent-running" | "terminal-busy"; timer: ReturnType<typeof setTimeout> }
  >();

  function armForceConfirm(
    workspaceId: string,
    confirmKey: string,
    reason: "agent-running" | "terminal-busy",
  ) {
    const existing = pendingForceConfirm.get(confirmKey);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      pendingForceConfirm.delete(confirmKey);
      controllers.get(workspaceId)?.refreshButton();
    }, 6_000);
    pendingForceConfirm.set(confirmKey, { reason, timer });
    controllers.get(workspaceId)?.refreshButton();
  }

  function consumeForceConfirm(confirmKey: string): boolean {
    const existing = pendingForceConfirm.get(confirmKey);
    if (!existing) return false;
    clearTimeout(existing.timer);
    pendingForceConfirm.delete(confirmKey);
    return true;
  }
  cleanups.push(
    subscribeTerminalHandoffs(() => {
      for (const ctrl of controllers.values()) ctrl.refreshButton();
    }),
  );
  let disposed = false;

  function getFocusedTab(workspaceId: string): PluginLayoutTab | null {
    try {
      const state = client.workspaceLayout(workspaceId).get();
      if (!state.focusedTabId) return null;
      return state.tabs.find((tab) => tab.id === state.focusedTabId) ?? null;
    } catch {
      return null;
    }
  }

  function findAgentTab(workspaceId: string, agentId: string): PluginLayoutTab | null {
    try {
      const state = client.workspaceLayout(workspaceId).get();
      return (
        state.tabs.find(
          (tab) => tab.panelId === "paseo/agent" && tab.params.agentId === agentId,
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  async function switchAgentTabToTui(
    workspaceId: string,
    agentId: string,
    sourceTab?: PluginLayoutTab | null,
    target?: TuiTarget,
  ) {
    if (busyWorkspaces.has(workspaceId)) return;
    const confirmKey = `agent:${workspaceId}:${agentId}`;
    const force = consumeForceConfirm(confirmKey);
    busyWorkspaces.add(workspaceId);
    controllers.get(workspaceId)?.refreshButton();

    try {
      const res = await client.rpc(handoffToTuiRpc, {
        workspaceId,
        agentId,
        target,
        ...(force ? { force: true } : {}),
      });
      if (!res.ok) {
        if (res.conflict) {
          armForceConfirm(workspaceId, confirmKey, res.conflictReason ?? "agent-running");
        }
        return;
      }

      if (res.target === "paseo" && res.terminalId) {
        setTerminalHandoff(res.terminalId, agentId);
        const layout = client.workspaceLayout(workspaceId);
        const tabToReplace = sourceTab ?? findAgentTab(workspaceId, agentId);
        const placement = tabToReplace?.paneId
          ? ({ type: "pane", paneId: tabToReplace.paneId } as const)
          : ({ type: "focused" } as const);

        layout.open(
          { panelId: "paseo/terminal", params: { terminalId: res.terminalId } },
          { placement },
        );
        // Replace the original Agent tab in-place so the same session is never open twice.
        if (tabToReplace) {
          layout.close(tabToReplace.id);
        }
      }
    } finally {
      busyWorkspaces.delete(workspaceId);
      controllers.get(workspaceId)?.refreshButton();
    }
  }

  async function openAgentChatAfterReturn(
    workspaceId: string,
    terminalTab: PluginLayoutTab,
    resolvedAgentId: string,
    agentWorkspaceId?: string,
  ) {
    // Ensure client session store has hydrated the agent (important right after fresh import
    // or when reusing an existing agent owned by another workspace sharing the same cwd).
    const refreshed = await client.paseo.agents
      .ref(resolvedAgentId)
      .refresh()
      .catch(() => null);
    const targetWorkspaceId =
      agentWorkspaceId ?? refreshed?.agent?.workspaceId ?? workspaceId;

    let composer = client.composers({ agentId: resolvedAgentId })[0] ?? null;
    if (!composer) {
      const deadline = Date.now() + 1_500;
      while (!composer && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
        try {
          composer = client.composers({ agentId: resolvedAgentId })[0] ?? null;
        } catch {
          break;
        }
      }
    }

    const currentLayout = client.workspaceLayout(workspaceId);

    if (targetWorkspaceId === workspaceId) {
      const placement = terminalTab.paneId
        ? ({ type: "pane", paneId: terminalTab.paneId } as const)
        : ({ type: "focused" } as const);

      try {
        currentLayout.open(
          { panelId: "paseo/agent", params: { agentId: resolvedAgentId } },
          { placement },
        );
        currentLayout.close(terminalTab.id);
      } catch {
        if (composer) {
          void composer.focus().catch(() => undefined);
        }
      }
      return;
    }

    // Cross-workspace agent: Paseo's workspace layout reconciler immediately prunes any
    // agent tab that does not belong to `workspaceId`. Close the finished terminal tab here,
    // ensure the agent tab is open in its owning workspace, and call `composer.focus()`
    // which invokes Paseo's native `navigateToAgent()` to jump straight to that workspace & tab.
    try {
      currentLayout.close(terminalTab.id);
    } catch {
      // Ignore if already closed
    }
    try {
      client.workspaceLayout(targetWorkspaceId).open(
        { panelId: "paseo/agent", params: { agentId: resolvedAgentId } },
        { placement: { type: "focused" } },
      );
    } catch {
      // Target workspace layout initializes on navigation
    }
    if (composer) {
      void composer.focus().catch(() => undefined);
    }
  }

  async function switchTuiTabBackToChat(
    workspaceId: string,
    terminalTab: PluginLayoutTab,
    terminalId: string,
    agentId?: string,
  ) {
    if (busyWorkspaces.has(workspaceId)) return;
    const confirmKey = `term:${workspaceId}:${terminalId}`;
    const force = consumeForceConfirm(confirmKey);
    busyWorkspaces.add(workspaceId);
    controllers.get(workspaceId)?.refreshButton();

    try {
      const res = await client.rpc(returnToChatRpc, {
        workspaceId,
        terminalId,
        ...(agentId ? { agentId } : {}),
        ...(force ? { force: true } : {}),
      });
      if (!res.ok) {
        if (res.conflict) {
          armForceConfirm(workspaceId, confirmKey, res.conflictReason ?? "terminal-busy");
        }
        return;
      }
      clearTerminalHandoff(terminalId);

      const resolvedAgentId = res.agentId ?? agentId;
      if (!resolvedAgentId) return;

      await openAgentChatAfterReturn(
        workspaceId,
        terminalTab,
        resolvedAgentId,
        res.agentWorkspaceId,
      );
    } finally {
      busyWorkspaces.delete(workspaceId);
      controllers.get(workspaceId)?.refreshButton();
    }
  }

  function computeButtonPatch(workspaceId: string) {
    const busy = busyWorkspaces.has(workspaceId);
    const focused = getFocusedTab(workspaceId);

    // Case 1: Active tab is any Terminal -> 1-click return/promote to synced Agent Chat
    if (
      focused?.panelId === "paseo/terminal" &&
      typeof focused.params.terminalId === "string"
    ) {
      const terminalId = focused.params.terminalId;
      const mappedAgentId = getAgentForTerminal(terminalId);
      const confirmPending = pendingForceConfirm.has(`term:${workspaceId}:${terminalId}`);
      return {
        title: confirmPending
          ? msg("conflictTermBusyTitle")
          : msg("toggleToChatTitle"),
        label: confirmPending
          ? msg("confirmForceToChat")
          : msg("toggleToChat"),
        icon: confirmPending ? ("AlertTriangle" as const) : ("MessageSquare" as const),
        disabled: busy,
        behavior: {
          kind: "action" as const,
          onPress: () => void switchTuiTabBackToChat(workspaceId, focused, terminalId, mappedAgentId),
        },
      };
    }

    // Case 2: Active tab is an Agent chat -> 1-click in-place switch to TUI terminal
    if (focused?.panelId === "paseo/agent" && typeof focused.params.agentId === "string") {
      const agentId = focused.params.agentId;
      const confirmPending = pendingForceConfirm.has(`agent:${workspaceId}:${agentId}`);
      return {
        title: confirmPending
          ? msg("conflictAgentRunningTitle")
          : msg("toggleToTuiTitle"),
        label: confirmPending
          ? msg("confirmForceToTui")
          : msg("toggleToTui"),
        icon: confirmPending ? ("AlertTriangle" as const) : ("Terminal" as const),
        disabled: busy,
        behavior: {
          kind: "action" as const,
          onPress: () => void switchAgentTabToTui(workspaceId, agentId, focused),
        },
      };
    }

    // Case 3: Any other tab (file / diff / plain shell) -> open popover to pick agent or Rex/Herdr
    return {
      title: msg("headerTitle"),
      label: msg("headerLabel"),
      icon: "Terminal" as const,
      disabled: busy,
      behavior: {
        kind: "popover" as const,
        Content: TuiHandoffPopover,
      },
    };
  }

  function ensureWorkspaceController(workspaceId: string, archived: boolean) {
    if (disposed) return;
    if (archived) {
      const existing = controllers.get(workspaceId);
      if (existing) {
        existing.unsubscribeLayout();
        existing.button.remove();
        controllers.delete(workspaceId);
      }
      return;
    }
    if (controllers.has(workspaceId)) return;

    const button = client.addHeaderButton({
      id: "tui-handoff",
      workspaceId,
      button: computeButtonPatch(workspaceId),
    });

    const refreshButton = () => {
      if (disposed) return;
      button.update(computeButtonPatch(workspaceId));
    };

    const unsubscribeLayout = client.workspaceLayout(workspaceId).subscribe(() => {
      refreshButton();
    });

    controllers.set(workspaceId, { button, unsubscribeLayout, refreshButton });

    // Hydrate any in-flight handoff mappings on this workspace (survives client reload).
    void client
      .rpc(listActiveHandoffsRpc, { workspaceId })
      .then((res) => {
        if (disposed) return;
        for (const item of res.mappings) {
          setTerminalHandoff(item.terminalId, item.agentId);
        }
      })
      .catch(() => undefined);
  }

  const unsubscribeUpdates = client.paseo.workspaces.subscribe((update) => {
    if (update.kind === "remove") {
      ensureWorkspaceController(update.id, true);
      return;
    }
    if (update.kind === "upsert" && update.workspace?.id) {
      ensureWorkspaceController(update.workspace.id, false);
    }
  });
  cleanups.push(unsubscribeUpdates);

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then((result) => {
      if (disposed) {
        void result.subscription?.release();
        return;
      }
      for (const workspace of result.entries) {
        ensureWorkspaceController(workspace.id, false);
      }
      if (result.subscription) {
        cleanups.push(() => {
          void result.subscription.release();
        });
      }
    })
    .catch(() => {
      void client.paseo.workspaces
        .list()
        .then((result) => {
          if (disposed) return;
          for (const workspace of result.entries) {
            ensureWorkspaceController(workspace.id, false);
          }
        })
        .catch(() => undefined);
    });

  async function runAgentHandoff(
    context: PluginAgentCommandContext,
    target?: TuiTarget,
  ) {
    await switchAgentTabToTui(
      context.workspace.id,
      context.agent.id,
      findAgentTab(context.workspace.id, context.agent.id),
      target,
    );
  }

  async function runReturnToChat(context: PluginWorkspaceCommandContext) {
    const focused = getFocusedTab(context.workspace.id);
    if (
      focused?.panelId === "paseo/terminal" &&
      typeof focused.params.terminalId === "string"
    ) {
      const terminalId = focused.params.terminalId;
      const mappedAgentId = getAgentForTerminal(terminalId);
      await switchTuiTabBackToChat(context.workspace.id, focused, terminalId, mappedAgentId);
    }
  }

  cleanups.push(
    client.addSlashCommand({
      name: "tui",
      description: msg("slashDesc"),
      argumentHint: msg("slashHint"),
      context: "agent",
      async onSubmit(context) {
        const arg = context.args.trim().toLowerCase();
        if (arg === "sync" || arg === "reload") {
          await context.rpc(syncAgentFromTuiRpc, { agentId: context.agent.id });
          return;
        }
        if (arg === "paseo" || arg === "rex" || arg === "herdr") {
          await runAgentHandoff(context, arg);
          return;
        }
        await runAgentHandoff(context);
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "tui-handoff-paseo",
      title: msg("cmdOpenPaseo"),
      icon: "Terminal",
      keywords: ["tui", "terminal", "resume", "cli", "pi", "codex", "claude"],
      context: "agent",
      onSelect: (ctx) => runAgentHandoff(ctx, "paseo"),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "tui-handoff-return-chat",
      title: msg("cmdReturnToChat"),
      icon: "MessageSquare",
      keywords: ["tui", "chat", "return", "back", "sync"],
      context: "workspace",
      onSelect: (ctx) => runReturnToChat(ctx),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "tui-handoff-rex",
      title: msg("cmdOpenRex"),
      icon: "ExternalLink",
      keywords: ["tui", "rex", "terminal", "resume"],
      context: "agent",
      onSelect: (ctx) => runAgentHandoff(ctx, "rex"),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "tui-handoff-herdr",
      title: msg("cmdOpenHerdr"),
      icon: "ExternalLink",
      keywords: ["tui", "herdr", "terminal", "resume"],
      context: "agent",
      onSelect: (ctx) => runAgentHandoff(ctx, "herdr"),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "tui-handoff-sync",
      title: msg("cmdSyncBack"),
      icon: "RefreshCw",
      keywords: ["tui", "sync", "reload", "chat"],
      context: "agent",
      onSelect: async (ctx) => {
        await ctx.rpc(syncAgentFromTuiRpc, { agentId: ctx.agent.id });
      },
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "tui-handoff-settings",
      title: msg("settingsTitle"),
      icon: "Terminal",
      Component: TuiHandoffSettingsScreen,
    }),
  );

  return () => {
    disposed = true;
    for (const pending of pendingForceConfirm.values()) {
      clearTimeout(pending.timer);
    }
    pendingForceConfirm.clear();
    for (const ctrl of controllers.values()) {
      ctrl.unsubscribeLayout();
      ctrl.button.remove();
    }
    controllers.clear();
    resetAllTerminalHandoffs();
    busyWorkspaces.clear();
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
