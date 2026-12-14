import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  exportVesperMigrationBundle,
  importVesperMigrationBundle,
  reconcileTrackedWorkersForTargetHost,
} from "../server/migration";
import { DEFAULT_PERSONAL_BOT_SETTINGS } from "../shared/contracts";

describe("Vesper host migration bundle", () => {
  it("promotes target-host remote workers to local when reconciling tracked-workers.json", () => {
    const raw = JSON.stringify([
      { hostId: "srv_dev", agentId: "a1", taskTitle: "Dev task" },
      { hostId: "srv_mac", agentId: "a2", taskTitle: "Mac task" },
    ]);
    const res = reconcileTrackedWorkersForTargetHost(raw, "srv_dev");
    assert.equal(res.promotedToLocalCount, 1);
    assert.equal(res.keptRemoteCount, 1);
    const parsed = JSON.parse(res.json ?? "[]") as Array<{ hostId: string; agentId: string }>;
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.hostId, "srv_mac");
  });

  it("exports and imports state cleanly with backup, provider fallback, and monitor reload", async () => {
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-mig-src-"));
    const dstDir = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-mig-dst-"));
    try {
      await fs.writeFile(path.join(srcDir, "MEMORY.md"), "# Memory\n- Prefer concise reports\n");
      await fs.writeFile(path.join(srcDir, "PROJECTS.md"), "# Projects\n## hot_graphv3\n");
      await fs.writeFile(
        path.join(srcDir, "managed-sessions.json"),
        JSON.stringify({ managed: ["srv_dev::w1"], released: [] }),
      );
      await fs.writeFile(
        path.join(srcDir, "tracked-workers.json"),
        JSON.stringify([
          { hostId: "srv_dev", agentId: "w1", taskTitle: "Dev worker" },
          { hostId: "srv_other", agentId: "w2", taskTitle: "Other worker" },
        ]),
      );

      // Existing file on destination should be backed up before overwrite.
      await fs.writeFile(path.join(dstDir, "MEMORY.md"), "# Old target memory\n");

      const fakeSrcPaseo = {
        hosts: {
          list: async () => ({
            self: { serverId: "srv_mac", label: "MacBook" },
            hosts: [],
          }),
        },
        workspaces: { list: async () => ({ workspaces: [] }) },
        agents: { list: async () => ({ agents: [] }) },
      };

      const bundle = await exportVesperMigrationBundle({
        paseo: fakeSrcPaseo as never,
        settings: {
          ...DEFAULT_PERSONAL_BOT_SETTINGS,
          provider: "pi/remote-magpie/group/neon",
        },
        baseDir: srcDir,
      });

      assert.equal(bundle.sourceHostId, "srv_mac");
      assert.match(bundle.memoryMd, /Prefer concise reports/);
      assert.match(bundle.projectsMd, /hot_graphv3/);

      let reloaded = false;
      const fakeDstPaseo = {
        hosts: {
          list: async () => ({
            self: { serverId: "srv_dev", label: "VM-8-247-tencentos" },
            hosts: [],
          }),
        },
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "claude", enabled: true, status: "ready" },
              { provider: "pi", enabled: false, status: "unavailable" },
            ],
          }),
        },
        workspaces: { list: async () => ({ workspaces: [] }) },
        agents: { list: async () => ({ agents: [] }) },
      };

      const imported = await importVesperMigrationBundle({
        paseo: fakeDstPaseo as never,
        bundleJson: JSON.stringify(bundle),
        currentSettings: DEFAULT_PERSONAL_BOT_SETTINGS,
        reloadWorkerMonitor: async () => {
          reloaded = true;
        },
        baseDir: dstDir,
        recreateThreads: false,
        preserveProvider: true,
      });

      assert.equal(reloaded, true);
      assert.equal(imported.promotedToLocalWorkers, 1);
      assert.equal(imported.adjustedProvider, "(auto)");
      assert.equal(imported.mergedSettings.provider, "");
      assert.equal(imported.warnings.length, 1);

      // Verify pre-migration backup preserved previous target MEMORY.md
      const backedUp = await fs.readFile(path.join(imported.backupDir, "MEMORY.md"), "utf8");
      assert.equal(backedUp, "# Old target memory\n");

      // Verify new MEMORY.md and reconciled tracked-workers.json were written
      const newMemory = await fs.readFile(path.join(dstDir, "MEMORY.md"), "utf8");
      assert.match(newMemory, /Prefer concise reports/);
      const tracked = JSON.parse(
        await fs.readFile(path.join(dstDir, "tracked-workers.json"), "utf8"),
      ) as Array<{ hostId: string }>;
      assert.equal(tracked.length, 1);
      assert.equal(tracked[0]!.hostId, "srv_other");
    } finally {
      await fs.rm(srcDir, { recursive: true, force: true });
      await fs.rm(dstDir, { recursive: true, force: true });
    }
  });
});
