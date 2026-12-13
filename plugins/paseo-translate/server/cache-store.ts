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
// Bounds daemon memory and the size of the cache file rewritten on every persist. Entry-count
// alone does not: 500 translations of very long replies would be tens of MB.
const MAX_CACHE_TOTAL_CHARS = 4_000_000;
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
  private readonly maxTotalChars: number;
  // Single-flight load: every caller awaits the same read, so concurrent lookups fired while
  // the file is still loading never see a half-populated map, and an early set() can never
  // persist a map that is missing the on-disk entries.
  private loadPromise: Promise<void> | null = null;
  private map = new Map<string, CachedTranslationEntry>();
  private totalChars = 0;
  // Coalesced single-flight persistence: a burst of set() calls produces at most one
  // in-flight write plus one trailing write, instead of N full-file rewrites.
  private dirty = false;
  private flushing: Promise<void> | null = null;

  constructor(options?: { filePath?: string; maxEntries?: number; maxTotalChars?: number }) {
    this.filePath = options?.filePath ?? DEFAULT_CACHE_FILE;
    this.maxEntries = options?.maxEntries ?? MAX_CACHE_ENTRIES;
    this.maxTotalChars = options?.maxTotalChars ?? MAX_CACHE_TOTAL_CHARS;
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) this.loadPromise = this.loadFromDisk();
    return this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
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
            this.putEntry({
              key: item.key,
              translatedText: item.translatedText,
              engineUsed: item.engineUsed,
              modelUsed: typeof item.modelUsed === "string" ? item.modelUsed : undefined,
              targetLang: item.targetLang,
              updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
            });
          }
        }
        // Files written before the size budget existed may exceed it
        this.evictOverBudget();
      }
    } catch {
      // Fresh cache on first run
    }
  }

  /** Inserts/replaces an entry as most-recently-used while keeping `totalChars` exact. */
  private putEntry(entry: CachedTranslationEntry): void {
    const previous = this.map.get(entry.key);
    if (previous) {
      this.totalChars -= previous.translatedText.length;
      this.map.delete(entry.key);
    }
    this.map.set(entry.key, entry);
    this.totalChars += entry.translatedText.length;
  }

  private evictOverBudget(): void {
    // Always keep the newest entry, even if it alone exceeds the char budget
    while (
      this.map.size > this.maxEntries ||
      (this.totalChars > this.maxTotalChars && this.map.size > 1)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.totalChars -= oldest.translatedText.length;
      this.map.delete(oldestKey);
    }
  }

  private async writeSnapshot(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const payload: CacheFilePayload = {
      version: 1,
      entries: Array.from(this.map.values()),
    };
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    // Compact JSON: this whole file is re-serialized on the daemon event loop per flush
    await writeFile(tmpPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmpPath, this.filePath);
    await chmod(this.filePath, 0o600).catch(() => undefined);
  }

  private async runFlushLoop(): Promise<void> {
    try {
      let lastError: unknown = null;
      while (this.dirty) {
        this.dirty = false;
        try {
          await this.writeSnapshot();
          lastError = null;
        } catch (err) {
          lastError = err;
        }
      }
      if (lastError) throw lastError;
    } finally {
      this.flushing = null;
    }
  }

  /**
   * Marks the in-memory map dirty and returns a promise that settles once a snapshot taken
   * after this call has been written. Calls made while a write is in flight share a single
   * trailing write instead of queueing one full rewrite each.
   */
  private schedulePersist(): Promise<void> {
    this.dirty = true;
    if (!this.flushing) this.flushing = this.runFlushLoop();
    return this.flushing;
  }

  /** Waits for any pending persistence to finish (errors are swallowed). */
  async flush(): Promise<void> {
    await this.flushing?.catch(() => undefined);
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
    this.putEntry({
      ...entry,
      updatedAt: Date.now(),
    });
    this.evictOverBudget();
    await this.schedulePersist();
  }

  async clear(): Promise<number> {
    await this.ensureLoaded();
    const count = this.map.size;
    this.map.clear();
    this.totalChars = 0;
    await this.schedulePersist();
    return count;
  }
}
