import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const BOT_HOME_DIR = path.join(os.homedir(), ".paseo", "personal-bot");
export const MEMORY_FILE_PATH = path.join(BOT_HOME_DIR, "MEMORY.md");
export const MAX_MEMORY_CHARS = 24_000;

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
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, content, "utf8");
  await fs.rename(tmpPath, filePath);
}

function normalizeMemoryContent(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized.length <= MAX_MEMORY_CHARS) {
    return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
  }
  return `${normalized.slice(0, MAX_MEMORY_CHARS - 40)}\n\n<!-- truncated at ${MAX_MEMORY_CHARS} chars -->\n`;
}

export async function readMemory(): Promise<MemorySnapshot> {
  await fs.mkdir(BOT_HOME_DIR, { recursive: true });
  try {
    const [content, stat] = await Promise.all([
      fs.readFile(MEMORY_FILE_PATH, "utf8"),
      fs.stat(MEMORY_FILE_PATH),
    ]);
    return {
      content,
      updatedAt: stat.mtime.toISOString(),
      filePath: MEMORY_FILE_PATH,
      charCount: content.length,
    };
  } catch {
    await atomicWrite(MEMORY_FILE_PATH, DEFAULT_MEMORY_TEMPLATE);
    return {
      content: DEFAULT_MEMORY_TEMPLATE,
      updatedAt: new Date().toISOString(),
      filePath: MEMORY_FILE_PATH,
      charCount: DEFAULT_MEMORY_TEMPLATE.length,
    };
  }
}

export async function writeMemory(rawContent: string): Promise<MemorySnapshot> {
  const content = normalizeMemoryContent(rawContent);
  await atomicWrite(MEMORY_FILE_PATH, content);
  return {
    content,
    updatedAt: new Date().toISOString(),
    filePath: MEMORY_FILE_PATH,
    charCount: content.length,
  };
}

export async function appendMemory(entry: string, section?: string): Promise<MemorySnapshot> {
  const current = await readMemory();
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
    while (insertAt < lines.length && !lines[insertAt].startsWith("## ")) {
      insertAt++;
    }
    // Insert right before trailing blank lines of the section
    while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === "") {
      insertAt--;
    }
    lines.splice(insertAt, 0, bullet);
    return writeMemory(lines.join("\n"));
  }

  const base = current.content.trimEnd();
  return writeMemory(`${base}\n\n${heading}\n${bullet}\n`);
}
