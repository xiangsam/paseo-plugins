import type {
  TaskRiskLevel,
  WorkerPermissionPolicy,
  WorkspaceIsolationMode,
} from "./contracts";

export interface ProviderModeLike {
  id: string;
  label?: string;
}

export function extractProviderId(providerSpec: string): string {
  const trimmed = providerSpec.trim();
  const slash = trimmed.indexOf("/");
  return slash >= 0 ? trimmed.slice(0, slash) : trimmed;
}

/**
 * Picks the concrete provider modeId from the target host's providers.snapshot()
 * so dispatched workers default to auto-approve (or full-access/bypass) harness permissions.
 */
export function pickWorkerModeId(
  modes: readonly ProviderModeLike[] | undefined,
  policy: WorkerPermissionPolicy,
  explicitModeId?: string,
): string | undefined {
  const explicit = explicitModeId?.trim();
  if (explicit) return explicit;
  if (policy === "default" || !modes || modes.length === 0) return undefined;

  const byId = new Map(modes.map((m) => [m.id.toLowerCase(), m.id]));
  const pickFirst = (candidates: readonly string[]) => {
    for (const c of candidates) {
      const hit = byId.get(c.toLowerCase());
      if (hit) return hit;
    }
    return undefined;
  };

  if (policy === "full") {
    return (
      pickFirst([
        "bypassPermissions",
        "full-access",
        "full",
        "yolo",
        "auto-review",
        "auto",
        "acceptEdits",
      ]) ??
      modes.find((m) => /bypass|full|yolo/i.test(`${m.id} ${m.label ?? ""}`))?.id
    );
  }

  // policy === "auto" -> auto-approve harness permissions
  return (
    pickFirst([
      "auto-review",
      "auto",
      "acceptEdits",
      "full-access",
      "bypassPermissions",
    ]) ??
    modes.find(
      (m) =>
        /auto|accept|edit/i.test(`${m.id} ${m.label ?? ""}`) &&
        !/plan|ask|default/i.test(m.id),
    )?.id
  );
}

/**
 * Decides whether a project-targeted dispatch (no explicit workspaceId) should
 * open a fresh Paseo git worktree workspace vs. reuse the main directory workspace.
 *
 * Aligns with Paseo's task-per-workspace philosophy:
 * - "worktree": always create an isolated worktree workspace.
 * - "directory": always open/reuse the main checkout workspace (read-only / ops / explicit main edits).
 * - "auto": automatically create a task-named worktree workspace for any branch-targeted
 *   or medium/high-risk project dispatch (falling back to main directory for non-git dirs),
 *   while keeping low-risk routine checks on the main directory workspace.
 */
export function shouldCreateWorktreeForDispatch(input: {
  isolation?: WorkspaceIsolationMode;
  riskLevel: TaskRiskLevel;
  branchName?: string | null;
  baseBranch?: string | null;
}): boolean {
  const isolation = input.isolation ?? "auto";
  if (isolation === "worktree") return true;
  if (isolation === "directory") return false;
  const explicitBranch = Boolean(input.branchName?.trim() || input.baseBranch?.trim());
  return explicitBranch || input.riskLevel !== "low";
}
