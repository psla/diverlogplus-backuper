import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DiveSyncClient } from "../client/syncClient.js";
import type { DiveMetadata } from "../protocol/messages.js";
import { DiveSyncServer } from "../server/syncServer.js";
import { BackupStore } from "../storage/backupStore.js";

describe("DiveSyncClient <-> DiveSyncServer loopback integration", () => {
  it("rejects invalid passcode during handshake", async () => {
    const serverDir = await fs.mkdtemp(path.join(os.tmpdir(), "diverlog-srv-auth-"));
    const serverStore = new BackupStore(serverDir);
    const server = new DiveSyncServer({
      store: serverStore,
      host: "127.0.0.1",
      port: 0,
      passcode: "654321",
      deviceName: "MockPhone",
      advertiseMdns: false,
    });

    try {
      const { port } = await server.start();
      const client = new DiveSyncClient({
        host: "127.0.0.1",
        port,
        passcode: "111111",
        deviceName: "LinuxCLI",
      });

      await assert.rejects(() => client.connect(), /invalid passcode/i);
    } finally {
      await server.stop();
      await fs.rm(serverDir, { recursive: true, force: true });
    }
  });

  it("performs multi-chunk backup (receive) and restore (send) end-to-end", async () => {
    const phoneDir = await fs.mkdtemp(path.join(os.tmpdir(), "diverlog-phone-"));
    const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), "diverlog-backup-"));
    const restoredPhoneDir = await fs.mkdtemp(path.join(os.tmpdir(), "diverlog-restored-"));

    const phoneStore = new BackupStore(phoneDir);
    const backupStore = new BackupStore(backupDir);
    const restoredPhoneStore = new BackupStore(restoredPhoneDir);

    // Seed two synthetic dive ZIP payloads (one > 5x chunk size to exercise multi-chunk lockstep)
    const dive1Meta: DiveMetadata = {
      duid: "4400_88210_20261120091500_101",
      location: "Bonaire, Salt Pier",
      diveDateTime: "2026-11-20 09:15:00",
      summary: "[32% Nitrox] SI: 00:00, BT: 62 min MD: 17.20 M",
      dateTimeModified: "2026-11-20 11:00:00",
      iconName: "no_deco_icon.png",
      photoPaths: ["salt_pier.jpg"],
      flag: "0",
      diveId: "101",
    };
    const dive2Meta: DiveMetadata = {
      duid: "4400_88210_20261120114500_102",
      location: "Bonaire, Hilma Hooker",
      diveDateTime: "2026-11-20 11:45:00",
      summary: "[32% Nitrox] SI: 01:28, BT: 49 min MD: 28.40 M",
      dateTimeModified: "2026-11-20 13:10:00",
      iconName: "no_deco_icon.png",
      photoPaths: [],
      flag: "0",
      diveId: "102",
    };

    const dive1Zip = Buffer.concat([Buffer.from("PK\x03\x04", "binary"), randomBytes(5_500)]);
    const dive2Zip = Buffer.concat([Buffer.from("PK\x03\x04", "binary"), randomBytes(777)]);

    await phoneStore.saveDive(dive1Meta.duid, dive1Zip, dive1Meta);
    await phoneStore.saveDive(dive2Meta.duid, dive2Zip, dive2Meta);

    const sourceServer = new DiveSyncServer({
      store: phoneStore,
      host: "127.0.0.1",
      port: 0,
      passcode: "246810",
      deviceName: "Pixel 11 Pro",
      advertiseMdns: false,
      chunkSizeBytes: 1_024,
    });

    const targetServer = new DiveSyncServer({
      store: restoredPhoneStore,
      host: "127.0.0.1",
      port: 0,
      passcode: "135791",
      deviceName: "New Pixel Phone",
      advertiseMdns: false,
      chunkSizeBytes: 1_024,
    });

    try {
      // 1. Backup (Receive) from sourceServer into backupStore
      const srcInfo = await sourceServer.start();
      const backupClient = new DiveSyncClient({
        host: "127.0.0.1",
        port: srcInfo.port,
        passcode: "246810",
        deviceName: "LinuxBackuper",
        chunkSizeBytes: 1_024,
      });

      const serverName = await backupClient.connect();
      assert.equal(serverName, "Pixel 11 Pro");

      const firstRun = await backupClient.backupToStore(backupStore);
      assert.equal(firstRun.remoteCount, 2);
      assert.equal(firstRun.downloaded.length, 2);
      assert.equal(firstRun.skipped.length, 0);
      assert.equal(firstRun.failed.length, 0);

      // Verify exact byte equality of backed-up archives
      assert.deepEqual(await backupStore.readDiveZip(dive1Meta.duid), dive1Zip);
      assert.deepEqual(await backupStore.readDiveZip(dive2Meta.duid), dive2Zip);

      // Second incremental backup should skip both unmodified dives
      const secondRun = await backupClient.backupToStore(backupStore);
      assert.equal(secondRun.downloaded.length, 0);
      assert.equal(secondRun.skipped.length, 2);

      // Forced backup re-downloads both
      const forcedRun = await backupClient.backupToStore(backupStore, { force: true });
      assert.equal(forcedRun.downloaded.length, 2);

      await backupClient.disconnect();

      // 2. Restore (Send) from backupStore into targetServer
      const dstInfo = await targetServer.start();
      const restoreClient = new DiveSyncClient({
        host: "127.0.0.1",
        port: dstInfo.port,
        passcode: "135791",
        deviceName: "LinuxBackuper",
        chunkSizeBytes: 1_024,
      });

      await restoreClient.connect();
      const restoreSummary = await restoreClient.restoreFromStore(backupStore);
      assert.equal(restoreSummary.uploaded.length, 2);
      assert.equal(restoreSummary.failed.length, 0);
      await restoreClient.disconnect();

      // Verify restored dives on targetServer match original bytes 100%
      assert.deepEqual(await restoredPhoneStore.readDiveZip(dive1Meta.duid), dive1Zip);
      assert.deepEqual(await restoredPhoneStore.readDiveZip(dive2Meta.duid), dive2Zip);

      const verifyResults = await backupStore.verifyAll();
      assert.equal(verifyResults.every((r) => r.ok), true);
    } finally {
      await sourceServer.stop();
      await targetServer.stop();
      await fs.rm(phoneDir, { recursive: true, force: true });
      await fs.rm(backupDir, { recursive: true, force: true });
      await fs.rm(restoredPhoneDir, { recursive: true, force: true });
    }
  });
});
