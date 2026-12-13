import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { TranslationCacheStore } from "../server/cache-store";

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "paseo-translate-cache-"));
}

function entry(key: string, translatedText: string) {
  return { key, translatedText, engineUsed: "free" as const, targetLang: "zh-CN" };
}

describe("TranslationCacheStore scalability", () => {
  it("serves concurrent lookups fired during the initial disk load from the loaded data", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "cache.json");
    try {
      const seed = new TranslationCacheStore({ filePath });
      await seed.set(entry("k1", "one"));
      await seed.set(entry("k2", "two"));

      const fresh = new TranslationCacheStore({ filePath });
      const [a, b, c] = await Promise.all([fresh.get("k1"), fresh.get("k2"), fresh.get("k1")]);
      assert.equal(a?.translatedText, "one");
      assert.equal(b?.translatedText, "two");
      assert.equal(c?.translatedText, "one");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("never drops on-disk entries when set() races the initial load", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "cache.json");
    try {
      const seed = new TranslationCacheStore({ filePath });
      await seed.set(entry("old", "persisted"));

      const fresh = new TranslationCacheStore({ filePath });
      await Promise.all([fresh.get("missing"), fresh.set(entry("new", "added"))]);

      const reopened = new TranslationCacheStore({ filePath });
      assert.equal((await reopened.get("old"))?.translatedText, "persisted");
      assert.equal((await reopened.get("new"))?.translatedText, "added");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("coalesces a burst of set() calls into far fewer full-file writes, all persisted", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "cache.json");
    try {
      const store = new TranslationCacheStore({ filePath });
      await store.get("warm-up");

      // Spy on full-snapshot writes (private at the type level only)
      const spied = store as unknown as { writeSnapshot: () => Promise<void> };
      const realWrite = spied.writeSnapshot.bind(store);
      let writes = 0;
      spied.writeSnapshot = async () => {
        writes++;
        await realWrite();
      };

      const N = 40;
      await Promise.all(Array.from({ length: N }, (_, i) => store.set(entry(`k${i}`, `v${i}`))));
      await store.flush();

      // One in-flight write plus one trailing write; previously one full rewrite per set()
      assert.ok(writes <= 2, `expected coalesced writes, saw ${writes}`);

      const reopened = new TranslationCacheStore({ filePath });
      for (let i = 0; i < N; i++) {
        assert.equal((await reopened.get(`k${i}`))?.translatedText, `v${i}`);
      }
      const leftovers = (await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"));
      assert.deepEqual(leftovers, []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("evicts least-recently-used entries past the total size budget but keeps the newest", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "cache.json");
    try {
      const store = new TranslationCacheStore({ filePath, maxEntries: 100, maxTotalChars: 25 });
      await store.set(entry("a", "x".repeat(10)));
      await store.set(entry("b", "x".repeat(10)));
      await store.get("a"); // refresh "a" so "b" becomes the LRU entry
      await store.set(entry("c", "x".repeat(10)));
      assert.equal(await store.get("b"), null);
      assert.ok(await store.get("a"));
      assert.ok(await store.get("c"));

      await store.set(entry("huge", "x".repeat(100)));
      assert.ok(await store.get("huge"), "newest entry is kept even when alone over budget");
      assert.equal(await store.get("a"), null);

      const reopened = new TranslationCacheStore({ filePath, maxTotalChars: 25 });
      assert.ok(await reopened.get("huge"));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
