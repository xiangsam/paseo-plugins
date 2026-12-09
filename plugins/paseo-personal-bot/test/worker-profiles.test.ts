import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PERSONAL_BOT_SETTINGS,
  DEFAULT_WORKER_PROFILES,
  type WorkerProfile,
} from "../shared/contracts";
import {
  formatWorkerProfilesPromptSection,
  getEffectiveWorkerProfiles,
  resolveWorkerProfileRouting,
} from "../server/worker-profiles";

describe("Worker Routing Profiles", () => {
  const configuredProfiles: WorkerProfile[] = [
    {
      id: "quick",
      name: "轻量排查",
      provider: "claude/sonnet-4-6",
      thinkingOptionId: "low",
      riskLevels: ["low"],
      useWhen: "只读检查与日志排查",
      enabled: true,
      builtIn: true,
    },
    {
      id: "standard",
      name: "主力开发",
      provider: "claude/opus-4-6",
      thinkingOptionId: "medium",
      riskLevels: ["medium"],
      useWhen: "常规功能开发与修 Bug",
      enabled: true,
      builtIn: true,
    },
    {
      id: "deep",
      name: "深度攻坚",
      provider: "codex/gpt-5.4",
      thinkingOptionId: "high",
      riskLevels: ["high"],
      useWhen: "复杂架构设计与代码评审",
      enabled: true,
      builtIn: true,
    },
    {
      id: "custom-review",
      name: "独立评审",
      provider: "codex/gpt-5.4",
      thinkingOptionId: "xhigh",
      riskLevels: [],
      useWhen: "PR 安全审查与算法推演",
      enabled: true,
      builtIn: false,
    },
  ];

  it("provides 3 built-in default preset slots when profiles are unset", () => {
    const eff = getEffectiveWorkerProfiles(undefined);
    assert.equal(eff.length, 3);
    assert.deepEqual(
      eff.map((p) => p.id),
      DEFAULT_WORKER_PROFILES.map((p) => p.id),
    );
  });

  it("resolves explicit profileId, riskLevel match, explicit providerOverride, and fallback cleanly", () => {
    const settings = {
      ...DEFAULT_PERSONAL_BOT_SETTINGS,
      workerProfiles: configuredProfiles,
      workerProvider: "claude/sonnet-4-6",
      provider: "claude/opus-4-6",
    };

    // 1. Explicit custom profileId
    const byCustomId = resolveWorkerProfileRouting({
      settings,
      profileId: "custom-review",
      riskLevel: "medium",
    });
    assert.equal(byCustomId.provider, "codex/gpt-5.4");
    assert.equal(byCustomId.thinkingOptionId, "xhigh");
    assert.equal(byCustomId.matchedProfile?.id, "custom-review");

    // 2. Risk-level auto-routing when profileId is omitted
    const byLowRisk = resolveWorkerProfileRouting({ settings, riskLevel: "low" });
    assert.equal(byLowRisk.provider, "claude/sonnet-4-6");
    assert.equal(byLowRisk.thinkingOptionId, "low");
    assert.equal(byLowRisk.matchedProfile?.id, "quick");

    const byHighRisk = resolveWorkerProfileRouting({ settings, riskLevel: "high" });
    assert.equal(byHighRisk.provider, "codex/gpt-5.4");
    assert.equal(byHighRisk.thinkingOptionId, "high");
    assert.equal(byHighRisk.matchedProfile?.id, "deep");

    // 3. Explicit providerOverride wins over riskLevel profile
    const byExplicitOverride = resolveWorkerProfileRouting({
      settings,
      riskLevel: "low",
      providerOverride: "pi/magpie/group/opus-5.5",
      thinkingOptionIdOverride: "max",
    });
    assert.equal(byExplicitOverride.provider, "pi/magpie/group/opus-5.5");
    assert.equal(byExplicitOverride.thinkingOptionId, "max");

    // 4. Fallback to configured profile -> legacy workerProvider when profiles have no provider
    const unsetRouting = resolveWorkerProfileRouting({
      settings: {
        ...DEFAULT_PERSONAL_BOT_SETTINGS,
        workerProfiles: DEFAULT_WORKER_PROFILES,
        workerProvider: "claude/opus-4-6",
        provider: "",
      },
      riskLevel: "high",
    });
    assert.equal(unsetRouting.provider, "claude/opus-4-6");
    assert.equal(unsetRouting.matchedProfile, undefined);
  });

  it("formats configured profiles into concise autonomous routing prompt instructions", () => {
    const emptyLines = formatWorkerProfilesPromptSection(DEFAULT_WORKER_PROFILES);
    assert.deepEqual(emptyLines, []);

    const lines = formatWorkerProfilesPromptSection(configuredProfiles);
    const joined = lines.join("\n");
    assert.match(joined, /`quick` \(轻量排查\): `claude\/sonnet-4-6` · thinking: low/);
    assert.match(joined, /`deep` \(深度攻坚\): `codex\/gpt-5\.4` · thinking: high/);
    assert.match(joined, /`custom-review` \(独立评审\): `codex\/gpt-5\.4` · thinking: xhigh/);
  });
});
