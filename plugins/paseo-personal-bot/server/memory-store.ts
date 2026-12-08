import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_BOT_HOME_DIR = path.join(os.homedir(), ".paseo", "personal-bot");
export const MEMORY_FILE_PATH = path.join(DEFAULT_BOT_HOME_DIR, "MEMORY.md");
export const MAX_MEMORY_CHARS = 24_000;
const MAX_HISTORY_SNAPSHOTS = 20;

export const DEFAULT_MEMORY_TEMPLATE = [
  "# Personal Bot Memory",
  "",
  "## Projects & Hosts",
  "- (Project aliases, repo paths, and preferred hosts will be recorded here.)",
  "",
  "## Preferences",
  "- (Working style, preferred models, review & reporting rules.)",
  "",
  "## Active Goals & Milestones",
  "- (Ongoing cross-project tasks and follow-ups.)",
  "",
  "## Ownership & Offloads",
  "- (Deliberately delegated routine tasks vs. high-stakes decisions you keep hands-on.)",
  "",
].join("\n");

export interface MemorySnapshot {
  content: string;
  updatedAt: string;
  filePath: string;
  charCount: number;
  undoCount: number;
  redactedSecrets?: number;
}

interface SecretPattern {
  label: string;
  regex: RegExp;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    label: "private-key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    label: "github-token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  },
  {
    label: "slack-token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  },
  {
    label: "aws-access-key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    label: "api-key",
    regex: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    label: "bearer-token",
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{24,}=*/g,
  },
];

/**
 * Redacts obvious API keys, tokens, and PEM private keys before writing to MEMORY.md
 * so credentials never leak into persistent prompt context.
 */
export function redactMemorySecrets(raw: string): {
  content: string;
  redactedCount: number;
} {
  let content = raw;
  let redactedCount = 0;

  for (const { label, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    content = content.replace(regex, (match, prefix?: string) => {
      redactedCount += 1;
      if (label === "bearer-token" && typeof prefix === "string") {
        return `${prefix}[REDACTED-SECRET]`;
      }
      return `[REDACTED-${label.toUpperCase()}]`;
    });
  }

  return { content, redactedCount };
}

function resolvePaths(baseDir?: string) {
  const root = baseDir ?? DEFAULT_BOT_HOME_DIR;
  return {
    root,
    memoryPath: path.join(root, "MEMORY.md"),
    historyDir: path.join(root, "memory-history"),
  };
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

function normalizeMemoryContent(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized.length <= MAX_MEMORY_CHARS) {
    return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
  }
  return `${normalized.slice(0, MAX_MEMORY_CHARS - 40)}\n\n<!-- truncated at ${MAX_MEMORY_CHARS} chars -->\n`;
}

async function listHistoryFiles(historyDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(historyDir);
    return entries.filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

async function saveHistorySnapshot(historyDir: string, previousContent: string): Promise<void> {
  if (!previousContent.trim()) return;
  await fs.mkdir(historyDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${stamp}-${crypto.randomUUID().slice(0, 6)}.md`;
  await atomicWrite(path.join(historyDir, filename), previousContent);

  // Prune old snapshots beyond MAX_HISTORY_SNAPSHOTS
  const files = await listHistoryFiles(historyDir);
  if (files.length > MAX_HISTORY_SNAPSHOTS) {
    const toRemove = files.slice(0, files.length - MAX_HISTORY_SNAPSHOTS);
    await Promise.all(
      toRemove.map((f) => fs.unlink(path.join(historyDir, f)).catch(() => undefined)),
    );
  }
}

export async function readMemory(baseDir?: string): Promise<MemorySnapshot> {
  const { root, memoryPath, historyDir } = resolvePaths(baseDir);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const historyFiles = await listHistoryFiles(historyDir);
  try {
    const [content, stat] = await Promise.all([
      fs.readFile(memoryPath, "utf8"),
      fs.stat(memoryPath),
    ]);
    return {
      content,
      updatedAt: stat.mtime.toISOString(),
      filePath: memoryPath,
      charCount: content.length,
      undoCount: historyFiles.length,
    };
  } catch {
    await atomicWrite(memoryPath, DEFAULT_MEMORY_TEMPLATE);
    return {
      content: DEFAULT_MEMORY_TEMPLATE,
      updatedAt: new Date().toISOString(),
      filePath: memoryPath,
      charCount: DEFAULT_MEMORY_TEMPLATE.length,
      undoCount: historyFiles.length,
    };
  }
}

export async function writeMemory(
  rawContent: string,
  options?: { baseDir?: string; skipSnapshot?: boolean },
): Promise<MemorySnapshot> {
  const { memoryPath, historyDir } = resolvePaths(options?.baseDir);
  const { content: sanitized, redactedCount } = redactMemorySecrets(rawContent);
  const content = normalizeMemoryContent(sanitized);

  if (!options?.skipSnapshot) {
    try {
      const prev = await fs.readFile(memoryPath, "utf8");
      if (prev !== content) {
        await saveHistorySnapshot(historyDir, prev);
      }
    } catch {
      // No previous file yet
    }
  }

  await atomicWrite(memoryPath, content);
  const historyFiles = await listHistoryFiles(historyDir);
  return {
    content,
    updatedAt: new Date().toISOString(),
    filePath: memoryPath,
    charCount: content.length,
    undoCount: historyFiles.length,
    ...(redactedCount > 0 ? { redactedSecrets: redactedCount } : {}),
  };
}

export async function undoMemory(baseDir?: string): Promise<{
  ok: boolean;
  snapshot?: MemorySnapshot;
  error?: string;
}> {
  const { memoryPath, historyDir } = resolvePaths(baseDir);
  const files = await listHistoryFiles(historyDir);
  if (files.length === 0) {
    return { ok: false, error: "No previous memory snapshot available to undo." };
  }

  const latest = files[files.length - 1]!;
  const latestPath = path.join(historyDir, latest);
  const previousContent = await fs.readFile(latestPath, "utf8");
  await atomicWrite(memoryPath, normalizeMemoryContent(previousContent));
  await fs.unlink(latestPath).catch(() => undefined);

  const remaining = await listHistoryFiles(historyDir);
  return {
    ok: true,
    snapshot: {
      content: normalizeMemoryContent(previousContent),
      updatedAt: new Date().toISOString(),
      filePath: memoryPath,
      charCount: normalizeMemoryContent(previousContent).length,
      undoCount: remaining.length,
    },
  };
}

export async function appendMemory(
  entry: string,
  section?: string,
  baseDir?: string,
): Promise<MemorySnapshot> {
  const current = await readMemory(baseDir);
  const trimmedEntry = entry.trim();
  if (!trimmedEntry) return current;

  const dateTag = new Date().toISOString().slice(0, 10);
  const bullet = trimmedEntry.startsWith("-")
    ? trimmedEntry
    : `- [${dateTag}] ${trimmedEntry}`;

  const heading = section?.trim() ? `## ${section.trim().replace(/^#+\s*/, "")}` : "## Notes";
  const lines = current.content.replace(/\r\n/g, "\n").split("\n");
  const headingIdx = lines.findIndex(
    (l) => l.trim().toLowerCase() === heading.toLowerCase(),
  );

  if (headingIdx >= 0) {
    let insertAt = headingIdx + 1;
    while (insertAt < lines.length && !lines[insertAt]!.startsWith("## ")) {
      insertAt++;
    }
    while (insertAt > headingIdx + 1 && lines[insertAt - 1]!.trim() === "") {
      insertAt--;
    }
    lines.splice(insertAt, 0, bullet);
    return writeMemory(lines.join("\n"), { baseDir });
  }

  const base = current.content.trimEnd();
  return writeMemory(`${base}\n\n${heading}\n${bullet}\n`, { baseDir });
}
