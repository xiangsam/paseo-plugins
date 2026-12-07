import { defineTranslations } from "@getpaseo/plugin/client";

export const messages = defineTranslations({
  resources: {
    en: {
      settingsTitle: "Claude Model Sync",
      cmdSyncNow: "Claude Model Sync: Sync modelPicker Now",
      sectionStatus: "Live sync status",
      sectionOptions: "Sync options",
      statusSynced: "Synced",
      statusSkipped: "No modelPicker found",
      statusDisabled: "Disabled",
      statusError: "Sync error",
      statusIdle: "Idle",
      syncNowButton: "Sync Now",
      syncingButton: "Syncing...",
      modelsCountLabel: "models",
      modeReplaceBadge: "Replace built-in",
      modeAppendBadge: "Append to built-in",
      enabledLabel: "Auto-watch ~/.claude/settings.json",
      enabledHint:
        "Automatically watches Claude settings.json and live-syncs modelPicker.options into Paseo without restarting.",
      modeLabel: "Sync mode",
      modeHint:
        "Auto follows modelPicker.replaceBuiltInOptions (replace built-in catalog when true, append when false).",
      modeAuto: "Auto",
      modeReplace: "Replace",
      modeAppend: "Append",
      capsLabel: "Parse CLAUDE_CODE_MODEL_CAPABILITIES",
      capsHint:
        "Maps effort, xhigh_effort, max_effort and modelSettings.effortLevel to Paseo thinking options.",
      aliasesLabel: "Include shorthand aliases (opus / sonnet / haiku)",
      aliasesHint:
        "Keep bare alias entries from modelPicker.options alongside explicit model IDs.",
      autoRefreshLabel: "Auto-refresh Claude provider",
      autoRefreshHint:
        "Immediately refreshes Paseo's Claude model list after syncing changes.",
      pathLabel: "Custom Claude settings.json path",
      pathHint:
        "Leave empty to auto-resolve $CLAUDE_CONFIG_DIR/settings.json or ~/.claude/settings.json.",
      toastSynced: "Synced Claude models from settings.json",
      toastSkipped: "No modelPicker.options found on this host",
    },
    "zh-CN": {
      settingsTitle: "Claude 模型自动同步",
      cmdSyncNow: "Claude 模型同步：立即从 settings.json 同步",
      sectionStatus: "实时同步状态",
      sectionOptions: "同步选项",
      statusSynced: "已同步",
      statusSkipped: "未检测到 modelPicker",
      statusDisabled: "已关闭",
      statusError: "同步失败",
      statusIdle: "等待中",
      syncNowButton: "立即同步",
      syncingButton: "同步中...",
      modelsCountLabel: "个模型",
      modeReplaceBadge: "替换内置列表",
      modeAppendBadge: "追加到内置列表",
      enabledLabel: "自动监听 ~/.claude/settings.json",
      enabledHint:
        "实时监听 Claude settings.json，当 magpie 等工具更新 modelPicker 时自动热同步到 Paseo，无需重启。",
      modeLabel: "同步模式",
      modeHint:
        "自动模式会遵循 modelPicker.replaceBuiltInOptions（为 true 时替换内置模型，否则追加）。",
      modeAuto: "自动",
      modeReplace: "替换内置",
      modeAppend: "追加",
      capsLabel: "解析 CLAUDE_CODE_MODEL_CAPABILITIES",
      capsHint:
        "自动把 effort / xhigh_effort / max_effort 及 modelSettings.effortLevel 映射为 Paseo 推理档位。",
      aliasesLabel: "保留简写别名（opus / sonnet / haiku）",
      aliasesHint: "与完整模型 ID 一并保留 modelPicker.options 中的简写别名条目。",
      autoRefreshLabel: "同步后自动刷新 Claude Provider",
      autoRefreshHint: "写入变更后立即刷新 Paseo 的 Claude 模型下拉列表。",
      pathLabel: "自定义 Claude settings.json 路径",
      pathHint: "留空自动读取 $CLAUDE_CONFIG_DIR/settings.json 或 ~/.claude/settings.json。",
      toastSynced: "已从 Claude settings.json 同步模型列表",
      toastSkipped: "当前 Host 未配置 modelPicker.options，未改动配置",
    },
  },
});
