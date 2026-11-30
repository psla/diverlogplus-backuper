import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { DiveMetadata } from "../protocol/messages.js";
import { BackupStore, sanitizeDuid } from "../storage/backupStore.js";

describe("BackupStore", () => {
  it("rejects unsafe DUIDs to prevent path traversal", () => {
    assert.equal(sanitizeDuid("1234_5678_20261129120000_1.zip"), "1234_5678_20261129120000_1");
    assert.throws(() => sanitizeDuid("../escape"), /Unsafe/);
    assert.throws(() => sanitizeDuid("foo/bar"), /Unsafe/);
    assert.throws(() => sanitizeDuid("foo\\bar"), /Unsafe/);
    assert.throws(() => sanitizeDuid(""), /Invalid/);
  });

  it("saves, tracks incremental changes, and verifies SHA-256 integrity", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "diverlog-store-test-"));
    try {
      const store = new BackupStore(tmpRoot);
      const meta: DiveMetadata = {
        duid: "6894_1001_20261129100000_1",
        location: "Cozumel",
        diveDateTime: "2026-11-29 10:00:00",
        summary: "[32% Nitrox] BT: 50 min MD: 22.00 M",
        dateTimeModified: "2026-11-29 11:00:00",
        iconName: "no_deco_icon.png",
        photoPaths: [],
        flag: "0",
        diveId: "1",
      };

      const zipBytes = Buffer.from("PK\x03\x04fake-zip-content-dive-1", "binary");
      assert.equal(await store.needsBackup(meta), true);

      const saved = await store.saveDive(meta.duid, zipBytes, meta);
      assert.equal(saved.sizeBytes, zipBytes.length);
      assert.equal(await store.needsBackup(meta), false);

      // Modified timestamp should trigger re-backup
      assert.equal(
        await store.needsBackup({ ...meta, dateTimeModified: "2026-11-29 12:00:00" }),
        true,
      );

      const okVerify = await store.verifyAll();
      assert.equal(okVerify.length, 1);
      assert.equal(okVerify[0]!.ok, true);

      // Corrupt the zip on disk and verify checksum detects it
      await fs.writeFile(store.diveZipPath(meta.duid), Buffer.from("PK\x03\x04corrupted-zip-data-11", "binary"));
      const badVerify = await store.verifyAll();
      assert.equal(badVerify[0]!.ok, false);
      assert.match(badVerify[0]!.reason ?? "", /mismatch/);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
