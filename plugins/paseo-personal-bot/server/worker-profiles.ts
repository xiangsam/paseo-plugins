import {
  DEFAULT_WORKER_PROFILES,
  type PersonalBotSettings,
  type TaskRiskLevel,
  type WorkerProfile,
} from "../shared/contracts";

export interface ResolvedWorkerRouting {
  provider: string;
  thinkingOptionId?: string;
  matchedProfile?: WorkerProfile;
}

/**
 * Normalizes a settings profile list so legacy/empty arrays cleanly fall back
 * to the 3 built-in slots while preserving any user edits and custom profiles.
 */
export function getEffectiveWorkerProfiles(
  profiles: readonly WorkerProfile[] | undefined,
): WorkerProfile[] {
  if (!profiles || profiles.length === 0) {
    return DEFAULT_WORKER_PROFILES.map((p) => ({ ...p, riskLevels: [...p.riskLevels] }));
  }
  return profiles.map((p) => ({
    ...p,
    riskLevels: Array.isArray(p.riskLevels) ? [...p.riskLevels] : [],
  }));
}

/**
 * Deterministic routing resolver for new Worker dispatches:
 * 1. Explicit `profileId` matching an enabled configured profile (with non-empty provider)
 * 2. Explicit `providerOverride` (e.g. user explicitly asked for a specific harness/model)
 * 3. Enabled configured profile matching `riskLevel` ("low" | "medium" | "high")
 * 4. Enabled configured fallback profile (preferring "standard", then first configured)
 * 5. Legacy `settings.workerProvider` -> `settings.provider`
 */
export function resolveWorkerProfileRouting(input: {
  settings: Pick<PersonalBotSettings, "workerProfiles" | "workerProvider" | "provider">;
  profileId?: string;
  riskLevel?: TaskRiskLevel;
  providerOverride?: string;
  thinkingOptionIdOverride?: string;
}): ResolvedWorkerRouting {
  const profiles = getEffectiveWorkerProfiles(input.settings.workerProfiles);
  const configured = profiles.filter((p) => p.enabled !== false && p.provider.trim().length > 0);
  const explicitProfileId = input.profileId?.trim().toLowerCase() ?? "";
  const explicitProvider = input.providerOverride?.trim() ?? "";
  const explicitThinking = input.thinkingOptionIdOverride?.trim() ?? "";
  const risk: TaskRiskLevel = input.riskLevel ?? "medium";

  // 1. Explicit profileId selected by Vesper
  if (explicitProfileId) {
    const byId = configured.find(
      (p) =>
        p.id.toLowerCase() === explicitProfileId ||
        p.name.trim().toLowerCase() === explicitProfileId,
    );
    if (byId) {
      return {
        provider: explicitProvider || byId.provider.trim(),
        thinkingOptionId: explicitThinking || byId.thinkingOptionId.trim() || undefined,
        matchedProfile: byId,
      };
    }
  }

  // 2. Explicit providerOverride (e.g. user explicitly said "用 Codex gpt-5.4 high 跑")
  if (explicitProvider) {
    const matchingProfile = configured.find(
      (p) => p.provider.trim().toLowerCase() === explicitProvider.toLowerCase(),
    );
    return {
      provider: explicitProvider,
      thinkingOptionId:
        explicitThinking || matchingProfile?.thinkingOptionId.trim() || undefined,
      matchedProfile: matchingProfile,
    };
  }

  // 3. Best enabled configured profile matching task riskLevel
  const byRisk = configured.find((p) => p.riskLevels.includes(risk));
  if (byRisk) {
    return {
      provider: byRisk.provider.trim(),
      thinkingOptionId: explicitThinking || byRisk.thinkingOptionId.trim() || undefined,
      matchedProfile: byRisk,
    };
  }

  // 4. General fallback among configured profiles (prefer "standard" -> first configured)
  const fallbackProfile =
    configured.find((p) => p.id === "standard") ?? configured[0];
  if (fallbackProfile) {
    return {
      provider: fallbackProfile.provider.trim(),
      thinkingOptionId: explicitThinking || fallbackProfile.thinkingOptionId.trim() || undefined,
      matchedProfile: fallbackProfile,
    };
  }

  // 5. Legacy flat workerProvider -> commander provider
  return {
    provider: input.settings.workerProvider.trim() || input.settings.provider.trim(),
    thinkingOptionId: explicitThinking || undefined,
  };
}

/**
 * Formats configured Worker Routing Profiles into concise system prompt instructions
 * so Vesper autonomously chooses the right Harness + Model + Thinking combination
 * for every task without blocking the user with confirmation dialogs.
 */
export function formatWorkerProfilesPromptSection(
  profiles: readonly WorkerProfile[] | undefined,
): string[] {
  const configured = getEffectiveWorkerProfiles(profiles).filter(
    (p) => p.enabled !== false && p.provider.trim().length > 0,
  );
  if (configured.length === 0) return [];

  const lines: string[] = [
    "   - User's Preferred Worker Profiles (autonomous routing — pick the best-fit `profileId` when calling `personal_bot_dispatch`, NEVER pause to ask which model unless the user explicitly asked to choose):",
  ];
  for (const p of configured) {
    const tiers = p.riskLevels.length > 0 ? ` · risk: ${p.riskLevels.join("/")}` : "";
    const thinking = p.thinkingOptionId.trim()
      ? ` · thinking: ${p.thinkingOptionId.trim()}`
      : "";
    const useWhen = p.useWhen.trim() ? ` — ${p.useWhen.trim()}` : "";
    lines.push(
      `     * \`${p.id}\` (${p.name}): \`${p.provider.trim()}\`${thinking}${tiers}${useWhen}`,
    );
  }
  lines.push(
    "     * Unless the user explicitly names a different model/harness in their prompt, ALWAYS pass `profileId` matching the task's difficulty/specialty instead of guessing a random provider.",
  );
  return lines;
}
