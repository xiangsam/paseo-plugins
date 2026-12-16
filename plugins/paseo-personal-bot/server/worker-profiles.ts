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
 * to the 3 built-in slots while preserving any user edits, per-host overrides, and custom profiles.
 */
export function getEffectiveWorkerProfiles(
  profiles: readonly WorkerProfile[] | undefined,
): WorkerProfile[] {
  if (!profiles || profiles.length === 0) {
    return DEFAULT_WORKER_PROFILES.map((p) => ({
      ...p,
      riskLevels: [...p.riskLevels],
      hostOverrides: {},
    }));
  }
  return profiles.map((p) => ({
    ...p,
    riskLevels: Array.isArray(p.riskLevels) ? [...p.riskLevels] : [],
    hostOverrides: p.hostOverrides && typeof p.hostOverrides === "object"
      ? { ...p.hostOverrides }
      : {},
  }));
}

/**
 * Resolves the effective Harness/Model + Thinking binding of a profile on a specific host:
 * 1. Explicit per-host override (`profile.hostOverrides[hostId]`) when its provider is set
 * 2. Global default (`profile.provider` / `profile.thinkingOptionId`)
 */
export function resolveProfileBindingForHost(
  profile: WorkerProfile,
  hostId?: string,
): { provider: string; thinkingOptionId?: string; isHostOverride: boolean } {
  const key = hostId?.trim() ?? "";
  if (key && profile.hostOverrides?.[key]?.provider?.trim()) {
    const ov = profile.hostOverrides[key]!;
    return {
      provider: ov.provider.trim(),
      thinkingOptionId: ov.thinkingOptionId?.trim() || undefined,
      isHostOverride: true,
    };
  }
  return {
    provider: profile.provider.trim(),
    thinkingOptionId: profile.thinkingOptionId.trim() || undefined,
    isHostOverride: false,
  };
}

export function isProfileConfiguredAnywhere(profile: WorkerProfile): boolean {
  if (profile.provider.trim().length > 0) return true;
  if (!profile.hostOverrides) return false;
  return Object.values(profile.hostOverrides).some((ov) => ov?.provider?.trim().length > 0);
}

/**
 * Deterministic host-aware routing resolver for new Worker dispatches:
 * 1. Explicit `profileId` matching an enabled profile configured for `hostId` (or globally)
 * 2. Explicit `providerOverride` (e.g. user explicitly asked for a specific harness/model)
 * 3. Enabled profile configured for `hostId` (or globally) matching `riskLevel`
 * 4. Enabled configured fallback profile (preferring "standard", then first configured)
 * 5. Legacy `settings.workerProvider` -> `settings.provider`
 */
export function resolveWorkerProfileRouting(input: {
  settings: Pick<PersonalBotSettings, "workerProfiles" | "workerProvider" | "provider">;
  hostId?: string;
  profileId?: string;
  riskLevel?: TaskRiskLevel;
  providerOverride?: string;
  thinkingOptionIdOverride?: string;
}): ResolvedWorkerRouting {
  const profiles = getEffectiveWorkerProfiles(input.settings.workerProfiles);
  const configuredForHost = profiles
    .filter((p) => p.enabled !== false)
    .map((profile) => ({
      profile,
      binding: resolveProfileBindingForHost(profile, input.hostId),
    }))
    .filter((entry) => entry.binding.provider.length > 0);

  const explicitProfileId = input.profileId?.trim().toLowerCase() ?? "";
  const explicitProvider = input.providerOverride?.trim() ?? "";
  const explicitThinking = input.thinkingOptionIdOverride?.trim() ?? "";
  const risk: TaskRiskLevel = input.riskLevel ?? "medium";

  // 1. Explicit profileId selected by Vesper
  if (explicitProfileId) {
    const hit = configuredForHost.find(
      (e) =>
        e.profile.id.toLowerCase() === explicitProfileId ||
        e.profile.name.trim().toLowerCase() === explicitProfileId,
    );
    if (hit) {
      return {
        provider: explicitProvider || hit.binding.provider,
        thinkingOptionId: explicitThinking || hit.binding.thinkingOptionId,
        matchedProfile: hit.profile,
      };
    }
  }

  // 2. Explicit providerOverride (e.g. user explicitly said "用 Codex gpt-5.4 high 跑")
  if (explicitProvider) {
    const matching = configuredForHost.find(
      (e) => e.binding.provider.toLowerCase() === explicitProvider.toLowerCase(),
    );
    return {
      provider: explicitProvider,
      thinkingOptionId: explicitThinking || matching?.binding.thinkingOptionId,
      matchedProfile: matching?.profile,
    };
  }

  // 3. Best enabled profile matching task riskLevel (preferring host-specific override if multiple match)
  const riskMatches = configuredForHost.filter((e) => e.profile.riskLevels.includes(risk));
  const byRisk = riskMatches.find((e) => e.binding.isHostOverride) ?? riskMatches[0];
  if (byRisk) {
    return {
      provider: byRisk.binding.provider,
      thinkingOptionId: explicitThinking || byRisk.binding.thinkingOptionId,
      matchedProfile: byRisk.profile,
    };
  }

  // 4. General fallback among configured profiles (prefer "standard" -> host-specific -> first configured)
  const fallback =
    configuredForHost.find((e) => e.profile.id === "standard") ??
    configuredForHost.find((e) => e.binding.isHostOverride) ??
    configuredForHost[0];
  if (fallback) {
    return {
      provider: fallback.binding.provider,
      thinkingOptionId: explicitThinking || fallback.binding.thinkingOptionId,
      matchedProfile: fallback.profile,
    };
  }

  // 5. Legacy flat workerProvider -> commander provider
  return {
    provider: input.settings.workerProvider.trim() || input.settings.provider.trim(),
    thinkingOptionId: explicitThinking || undefined,
  };
}

/**
 * Formats configured Worker Routing Profiles (including per-host overrides) into concise
 * system prompt instructions so Vesper picks `profileId` autonomously per task and lets
 * the host-aware router apply each host's exact Harness + Model + Thinking combination.
 */
export function formatWorkerProfilesPromptSection(
  profiles: readonly WorkerProfile[] | undefined,
  hostLabelsById?: Readonly<Record<string, string>>,
): string[] {
  const configured = getEffectiveWorkerProfiles(profiles).filter(
    (p) => p.enabled !== false && isProfileConfiguredAnywhere(p),
  );
  if (configured.length === 0) return [];

  const lines: string[] = [
    "   - User's Preferred Worker Profiles (host-aware autonomous routing — pass `profileId` when calling `personal_bot_dispatch`, NEVER pause to ask which model unless the user explicitly asked to choose):",
  ];
  for (const p of configured) {
    const bindingParts: string[] = [];
    if (p.provider.trim()) {
      const th = p.thinkingOptionId.trim() ? ` (${p.thinkingOptionId.trim()})` : "";
      bindingParts.push(`default=\`${p.provider.trim()}\`${th}`);
    }
    const sortedOverrides = Object.entries(p.hostOverrides ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    for (const [hostId, ov] of sortedOverrides) {
      if (!ov?.provider?.trim()) continue;
      const hostName = hostLabelsById?.[hostId] || hostId;
      const th = ov.thinkingOptionId?.trim() ? ` (${ov.thinkingOptionId.trim()})` : "";
      bindingParts.push(`${hostName}=\`${ov.provider.trim()}\`${th}`);
    }
    const tiers = p.riskLevels.length > 0 ? ` · risk: ${p.riskLevels.join("/")}` : "";
    const useWhen = p.useWhen.trim() ? ` — ${p.useWhen.trim()}` : "";
    lines.push(
      `     * \`${p.id}\` (${p.name}): ${bindingParts.join(", ")}${tiers}${useWhen}`,
    );
  }
  lines.push(
    "     * Each host automatically uses its own configured model binding for the chosen `profileId` (falling back to `default` if unset for that host). Unless the user explicitly names a different model/harness, ALWAYS pass `profileId` instead of guessing a random provider.",
  );
  return lines;
}
