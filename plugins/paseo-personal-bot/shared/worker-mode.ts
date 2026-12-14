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

export interface WorkerToolPolicy {
  preapproved: Array<
    | { kind: "mcp"; server: string; tool: string }
    | { kind: "tool"; name: string }
  >;
  unmatched?: "ask" | "deny";
  denyMessage?: string;
}

const READ_ONLY_NATIVE_TOOLS: readonly string[] = [
  // Claude Code read-only tools
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  // Pi / OpenCode / Codex read-only tools
  "read",
  "grep",
  "find",
  "ls",
  "read_file",
  "list_dir",
  "grep_files",
  "web_search",
  "web_fetch",
];

/**
 * Protocol-level read-only ToolPolicy (Paseo 0.21+) enforced by the daemon on top of
 * non-bypass provider modes: preapproves cross-provider read/search tools and denies writes/shell.
 */
export function buildReadOnlyToolPolicy(botName = "Vesper"): WorkerToolPolicy {
  return {
    preapproved: READ_ONLY_NATIVE_TOOLS.map((name) => ({ kind: "tool" as const, name })),
    unmatched: "deny",
    denyMessage: `Read-only audit worker dispatched by ${botName}: file writes, edits, and mutating commands are blocked.`,
  };
}

/**
 * Picks a safe non-bypass permission mode so Paseo's daemon ToolPolicy actually intercepts
 * write/shell tool calls for read-only workers.
 */
export function pickReadOnlyModeId(
  modes: readonly ProviderModeLike[] | undefined,
  explicitModeId?: string,
): string | undefined {
  const explicit = explicitModeId?.trim();
  if (explicit) return explicit;
  if (!modes || modes.length === 0) return undefined;
  const byId = new Map(modes.map((m) => [m.id.toLowerCase(), m.id]));
  for (const candidate of ["read-only", "readonly", "plan", "default", "ask"]) {
    const hit = byId.get(candidate);
    if (hit) return hit;
  }
  return modes.find(
    (m) =>
      /read.?only|plan|default|ask/i.test(`${m.id} ${m.label ?? ""}`) &&
      !/bypass|full|yolo|auto|accept/i.test(m.id),
  )?.id;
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
 *   while keeping low-risk or read-only routine checks on the main directory workspace.
 */
export function shouldCreateWorktreeForDispatch(input: {
  isolation?: WorkspaceIsolationMode;
  riskLevel: TaskRiskLevel;
  readOnly?: boolean;
  branchName?: string | null;
  baseBranch?: string | null;
}): boolean {
  const isolation = input.isolation ?? "auto";
  if (isolation === "worktree") return true;
  if (isolation === "directory") return false;
  if (input.readOnly) return false;
  const explicitBranch = Boolean(input.branchName?.trim() || input.baseBranch?.trim());
  return explicitBranch || input.riskLevel !== "low";
}
