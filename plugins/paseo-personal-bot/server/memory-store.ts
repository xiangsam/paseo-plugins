import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { BotResolvedDecisionRule, MemoryDocKind } from "../shared/contracts";

const DEFAULT_BOT_HOME_DIR = path.join(os.homedir(), ".paseo", "personal-bot");
export const MEMORY_FILE_PATH = path.join(DEFAULT_BOT_HOME_DIR, "MEMORY.md");
export const PROJECTS_FILE_PATH = path.join(DEFAULT_BOT_HOME_DIR, "PROJECTS.md");
export const RESOLVED_DECISIONS_FILE_PATH = path.join(
  DEFAULT_BOT_HOME_DIR,
  "resolved-decisions.json",
);
const MAX_RESOLVED_DECISION_RULES = 120;
const RESOLVED_DECISION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_MEMORY_CHARS = 24_000;
const MAX_HISTORY_SNAPSHOTS = 20;

export const DEFAULT_MEMORY_TEMPLATE = [
  "# Vesper Memory",
  "",
  "## Hosts & Environment",
  "- (Static host aliases, repo paths, GPU pools, and stable infra facts.)",
  "",
  "## Preferences & Guardrails",
  "- (Working style, model preferences, reporting & review rules.)",
  "",
].join("\n");

export const DEFAULT_PROJECTS_TEMPLATE = [
  "# Active Projects & Tracks (Auto-maintained by Vesper)",
  "",
  "## Needs Your Call",
  "- (None right now — open decisions with recommended options appear here.)",
  "",
  "## Active Projects",
  "- (Vesper keeps living project tracks, ongoing streams, external waits, and active worker links up to date here so progress never stays trapped inside a single long session.)",
  "",
].join("\n");

export interface MemorySnapshot {
  content: string;
  updatedAt: string;
  filePath: string;
  charCount: number;
  undoCount: number;
  revision?: string;
  redactedSecrets?: number;
}

export class MemoryConflictError extends Error {
  readonly latest: MemorySnapshot;
  constructor(message: string, latest: MemorySnapshot) {
    super(message);
    this.name = "MemoryConflictError";
    this.latest = latest;
  }
}

const docWriteLocks = new Map<string, Promise<unknown>>();

function computeDocRevision(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 12);
}

/**
 * Serializes mutations to the same (baseDir, doc) so concurrent project threads
 * never interleave snapshot/append/write operations or corrupt undo history.
 */
async function withDocWriteLock<T>(
  doc: MemoryDocKind,
  baseDir: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `${baseDir ?? DEFAULT_BOT_HOME_DIR}::${doc}`;
  const prev = docWriteLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  docWriteLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (docWriteLocks.get(key) === tail) {
      docWriteLocks.delete(key);
    }
  }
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

function resolvePaths(doc: MemoryDocKind = "memory", baseDir?: string) {
  const root = baseDir ?? DEFAULT_BOT_HOME_DIR;
  if (doc === "projects") {
    return {
      root,
      filePath: path.join(root, "PROJECTS.md"),
      historyDir: path.join(root, "projects-history"),
      defaultTemplate: DEFAULT_PROJECTS_TEMPLATE,
    };
  }
  return {
    root,
    filePath: path.join(root, "MEMORY.md"),
    historyDir: path.join(root, "memory-history"),
    defaultTemplate: DEFAULT_MEMORY_TEMPLATE,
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

export async function readDoc(
  doc: MemoryDocKind = "memory",
  baseDir?: string,
): Promise<MemorySnapshot> {
  const { root, filePath, historyDir, defaultTemplate } = resolvePaths(doc, baseDir);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const historyFiles = await listHistoryFiles(historyDir);
  try {
    const [content, stat] = await Promise.all([
      fs.readFile(filePath, "utf8"),
      fs.stat(filePath),
    ]);
    return {
      content,
      updatedAt: stat.mtime.toISOString(),
      filePath,
      charCount: content.length,
      undoCount: historyFiles.length,
      revision: computeDocRevision(content),
    };
  } catch {
    await atomicWrite(filePath, defaultTemplate);
    return {
      content: defaultTemplate,
      updatedAt: new Date().toISOString(),
      filePath,
      charCount: defaultTemplate.length,
      undoCount: historyFiles.length,
      revision: computeDocRevision(defaultTemplate),
    };
  }
}

async function writeDocUnlocked(
  doc: MemoryDocKind,
  rawContent: string,
  options?: { baseDir?: string; skipSnapshot?: boolean; expectedRevision?: string },
): Promise<MemorySnapshot> {
  const { filePath, historyDir } = resolvePaths(doc, options?.baseDir);
  const { content: sanitized, redactedCount } = redactMemorySecrets(rawContent);
  const content = normalizeMemoryContent(sanitized);

  let prevContent: string | null = null;
  try {
    prevContent = await fs.readFile(filePath, "utf8");
  } catch {
    prevContent = null;
  }

  if (options?.expectedRevision && prevContent !== null) {
    const currentRevision = computeDocRevision(prevContent);
    if (currentRevision !== options.expectedRevision) {
      const latest = await readDoc(doc, options.baseDir);
      throw new MemoryConflictError(
        `Concurrent modification detected on ${doc === "projects" ? "PROJECTS.md" : "MEMORY.md"} (expected revision ${options.expectedRevision}, current ${currentRevision}). Re-read and merge before retrying.`,
        latest,
      );
    }
  }

  if (!options?.skipSnapshot && prevContent !== null && prevContent !== content) {
    await saveHistorySnapshot(historyDir, prevContent);
  }

  await atomicWrite(filePath, content);
  const historyFiles = await listHistoryFiles(historyDir);
  return {
    content,
    updatedAt: new Date().toISOString(),
    filePath,
    charCount: content.length,
    undoCount: historyFiles.length,
    revision: computeDocRevision(content),
    ...(redactedCount > 0 ? { redactedSecrets: redactedCount } : {}),
  };
}

export async function writeDoc(
  doc: MemoryDocKind,
  rawContent: string,
  options?: { baseDir?: string; skipSnapshot?: boolean; expectedRevision?: string },
): Promise<MemorySnapshot> {
  return withDocWriteLock(doc, options?.baseDir, () => writeDocUnlocked(doc, rawContent, options));
}

export async function undoDoc(
  doc: MemoryDocKind = "memory",
  baseDir?: string,
): Promise<{
  ok: boolean;
  snapshot?: MemorySnapshot;
  error?: string;
}> {
  return withDocWriteLock(doc, baseDir, async () => {
    const { filePath, historyDir } = resolvePaths(doc, baseDir);
    const files = await listHistoryFiles(historyDir);
    if (files.length === 0) {
      const label = doc === "projects" ? "PROJECTS.md" : "MEMORY.md";
      return { ok: false, error: `No previous ${label} snapshot available to undo.` };
    }

    const latest = files[files.length - 1]!;
    const latestPath = path.join(historyDir, latest);
    const previousContent = await fs.readFile(latestPath, "utf8");
    const normalized = normalizeMemoryContent(previousContent);
    await atomicWrite(filePath, normalized);
    await fs.unlink(latestPath).catch(() => undefined);

    const remaining = await listHistoryFiles(historyDir);
    return {
      ok: true,
      snapshot: {
        content: normalized,
        updatedAt: new Date().toISOString(),
        filePath,
        charCount: normalized.length,
        undoCount: remaining.length,
        revision: computeDocRevision(normalized),
      },
    };
  });
}

export async function appendDoc(
  doc: MemoryDocKind,
  entry: string,
  section?: string,
  baseDir?: string,
): Promise<MemorySnapshot> {
  return withDocWriteLock(doc, baseDir, async () => {
    const current = await readDoc(doc, baseDir);
    const trimmedEntry = entry.trim();
    if (!trimmedEntry) return current;

    const dateTag = new Date().toISOString().slice(0, 10);
    const bullet = trimmedEntry.startsWith("-")
      ? trimmedEntry
      : `- [${dateTag}] ${trimmedEntry}`;

    const fallbackHeading = doc === "projects" ? "## Active Projects" : "## Notes";
    const heading = section?.trim() ? `## ${section.trim().replace(/^#+\s*/, "")}` : fallbackHeading;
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
      return writeDocUnlocked(doc, lines.join("\n"), { baseDir });
    }

    const base = current.content.trimEnd();
    return writeDocUnlocked(doc, `${base}\n\n${heading}\n${bullet}\n`, { baseDir });
  });
}

export function readMemory(baseDir?: string): Promise<MemorySnapshot> {
  return readDoc("memory", baseDir);
}

export function writeMemory(
  rawContent: string,
  options?: { baseDir?: string; skipSnapshot?: boolean; expectedRevision?: string },
): Promise<MemorySnapshot> {
  return writeDoc("memory", rawContent, options);
}

export function undoMemory(baseDir?: string) {
  return undoDoc("memory", baseDir);
}

export function appendMemory(
  entry: string,
  section?: string,
  baseDir?: string,
): Promise<MemorySnapshot> {
  return appendDoc("memory", entry, section, baseDir);
}

export function readProjects(baseDir?: string): Promise<MemorySnapshot> {
  return readDoc("projects", baseDir);
}

export function writeProjects(
  rawContent: string,
  options?: { baseDir?: string; skipSnapshot?: boolean; expectedRevision?: string },
): Promise<MemorySnapshot> {
  return writeDoc("projects", rawContent, options);
}

export function undoProjects(baseDir?: string) {
  return undoDoc("projects", baseDir);
}

export function appendProjects(
  entry: string,
  section?: string,
  baseDir?: string,
): Promise<MemorySnapshot> {
  return appendDoc("projects", entry, section, baseDir);
}

function resolveDecisionsFilePath(baseDir?: string): string {
  return path.join(baseDir ?? DEFAULT_BOT_HOME_DIR, "resolved-decisions.json");
}

function pruneResolvedDecisionRules(
  rules: readonly BotResolvedDecisionRule[],
  now = Date.now(),
): BotResolvedDecisionRule[] {
  const cutoff = now - RESOLVED_DECISION_RETENTION_MS;
  return rules
    .filter(
      (r) =>
        r &&
        typeof r.id === "string" &&
        typeof r.threadAgentId === "string" &&
        r.threadAgentId.trim().length > 0 &&
        typeof r.resolvedAtMs === "number" &&
        Number.isFinite(r.resolvedAtMs) &&
        r.resolvedAtMs >= cutoff,
    )
    .slice(-MAX_RESOLVED_DECISION_RULES);
}

export async function readResolvedDecisionRules(
  baseDir?: string,
): Promise<BotResolvedDecisionRule[]> {
  const filePath = resolveDecisionsFilePath(baseDir);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as { rules?: unknown };
    if (!parsed || !Array.isArray(parsed.rules)) return [];
    const normalized: BotResolvedDecisionRule[] = [];
    for (const item of parsed.rules) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.threadAgentId !== "string" || typeof rec.resolvedAtMs !== "number") {
        continue;
      }
      normalized.push({
        id: typeof rec.id === "string" ? rec.id : `dr-${rec.resolvedAtMs}`,
        threadAgentId: rec.threadAgentId,
        resolvedAtMs: rec.resolvedAtMs,
        resolveAllPrior: Boolean(rec.resolveAllPrior),
        keywords: Array.isArray(rec.keywords)
          ? rec.keywords
              .filter((k): k is string => typeof k === "string" && k.trim().length >= 2)
              .map((k) => k.trim())
              .slice(0, 12)
          : [],
      });
    }
    return pruneResolvedDecisionRules(normalized);
  } catch {
    return [];
  }
}

export async function recordResolvedDecisionRule(
  input: {
    threadAgentId: string;
    resolveAllPrior?: boolean;
    keywords?: readonly string[];
    resolvedAtMs?: number;
  },
  baseDir?: string,
): Promise<BotResolvedDecisionRule> {
  const key = `${baseDir ?? DEFAULT_BOT_HOME_DIR}::resolved-decisions`;
  const prev = docWriteLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  docWriteLocks.set(key, tail);
  await prev;

  try {
    const now = typeof input.resolvedAtMs === "number" ? input.resolvedAtMs : Date.now();
    const cleanKeywords = Array.from(
      new Set(
        (input.keywords ?? [])
          .map((k) => k.trim())
          .filter((k) => k.length >= 2)
          .slice(0, 12),
      ),
    );
    const rule: BotResolvedDecisionRule = {
      id: `dr-${now}-${crypto.randomBytes(3).toString("hex")}`,
      threadAgentId: input.threadAgentId.trim(),
      resolvedAtMs: now,
      resolveAllPrior: Boolean(input.resolveAllPrior),
      keywords: cleanKeywords,
    };
    const existing = await readResolvedDecisionRules(baseDir);
    const next = pruneResolvedDecisionRules([...existing, rule], now);
    const filePath = resolveDecisionsFilePath(baseDir);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, `${JSON.stringify({ rules: next }, null, 2)}\n`, "utf8");
    return rule;
  } finally {
    release();
    if (docWriteLocks.get(key) === tail) {
      docWriteLocks.delete(key);
    }
  }
}
