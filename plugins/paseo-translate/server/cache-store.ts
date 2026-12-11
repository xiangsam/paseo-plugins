import crypto from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TranslateSourceType } from "../shared/contracts";

export interface CachedTranslationEntry {
  key: string;
  translatedText: string;
  engineUsed: "openai" | "anthropic" | "free";
  modelUsed?: string;
  targetLang: string;
  updatedAt: number;
}

interface CacheFilePayload {
  version: 1;
  entries: CachedTranslationEntry[];
}

const MAX_CACHE_ENTRIES = 500;
const DEFAULT_CACHE_DIR = path.join(os.homedir(), ".paseo", "paseo-translate");
const DEFAULT_CACHE_FILE = path.join(DEFAULT_CACHE_DIR, "cache.json");

export function computeTranslationCacheKey(input: {
  text: string;
  sourceType: TranslateSourceType;
  targetLang: string;
  engineSignature: string;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        input.sourceType,
        input.targetLang,
        input.engineSignature,
        input.text,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}

export class TranslationCacheStore {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private loaded = false;
  private map = new Map<string, CachedTranslationEntry>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options?: { filePath?: string; maxEntries?: number }) {
    this.filePath = options?.filePath ?? DEFAULT_CACHE_FILE;
    this.maxEntries = options?.maxEntries ?? MAX_CACHE_ENTRIES;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CacheFilePayload>;
      if (Array.isArray(parsed.entries)) {
        for (const item of parsed.entries) {
          if (
            item &&
            typeof item.key === "string" &&
            typeof item.translatedText === "string" &&
            typeof item.targetLang === "string" &&
            (item.engineUsed === "openai" ||
              item.engineUsed === "anthropic" ||
              item.engineUsed === "free")
          ) {
            this.map.set(item.key, {
              key: item.key,
              translatedText: item.translatedText,
              engineUsed: item.engineUsed,
              modelUsed: typeof item.modelUsed === "string" ? item.modelUsed : undefined,
              targetLang: item.targetLang,
              updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
            });
          }
        }
      }
    } catch {
      // Fresh cache on first run
    }
  }

  private schedulePersist(): Promise<void> {
    const task = this.writeChain.then(async () => {
      const dir = path.dirname(this.filePath);
      await mkdir(dir, { recursive: true });
      const payload: CacheFilePayload = {
        version: 1,
        entries: Array.from(this.map.values()),
      };
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmpPath, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tmpPath, this.filePath);
      await chmod(this.filePath, 0o600).catch(() => undefined);
    });
    this.writeChain = task.catch(() => undefined);
    return task;
  }

  async get(key: string): Promise<CachedTranslationEntry | null> {
    await this.ensureLoaded();
    const hit = this.map.get(key);
    if (!hit) return null;
    // Refresh LRU order in memory
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  async set(entry: Omit<CachedTranslationEntry, "updatedAt">): Promise<void> {
    await this.ensureLoaded();
    this.map.delete(entry.key);
    this.map.set(entry.key, {
      ...entry,
      updatedAt: Date.now(),
    });
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
    await this.schedulePersist();
  }

  async clear(): Promise<number> {
    await this.ensureLoaded();
    const count = this.map.size;
    this.map.clear();
    await this.schedulePersist();
    return count;
  }
}
