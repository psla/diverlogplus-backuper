import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { DiveMetadata } from "../protocol/messages.js";

export interface StoredDiveRecord {
  duid: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  backedUpAt: string;
  metadata: DiveMetadata;
}

export interface BackupManifest {
  schemaVersion: 1;
  updatedAt: string;
  dives: Record<string, StoredDiveRecord>;
}

export interface VerifyResult {
  duid: string;
  ok: boolean;
  reason?: string;
}

/**
 * Validates and sanitizes a DUID so it can never escape the backup directory.
 */
export function sanitizeDuid(raw: string): string {
  const trimmed = raw.trim().replace(/\.zip$/i, "");
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new Error(`Invalid DUID: "${raw}"`);
  }
  if (/[/\\:\0]/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Unsafe characters in DUID: "${raw}"`);
  }
  return trimmed;
}

export function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Local directory-based backup store for DiverLog+ dive archives.
 *
 * Layout:
 *   <rootDir>/
 *     manifest.json
 *     dives/
 *       <DUID>.zip
 */
export class BackupStore {
  readonly rootDir: string;
  readonly divesDir: string;
  readonly manifestPath: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.divesDir = path.join(this.rootDir, "dives");
    this.manifestPath = path.join(this.rootDir, "manifest.json");
  }

  async init(): Promise<void> {
    await fs.mkdir(this.divesDir, { recursive: true });
  }

  async loadManifest(): Promise<BackupManifest> {
    try {
      const content = await fs.readFile(this.manifestPath, "utf8");
      const parsed = JSON.parse(content) as BackupManifest;
      if (parsed && parsed.schemaVersion === 1 && parsed.dives && typeof parsed.dives === "object") {
        return parsed;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      dives: {},
    };
  }

  async saveManifest(manifest: BackupManifest): Promise<void> {
    await this.init();
    manifest.updatedAt = new Date().toISOString();
    const tmpPath = `${this.manifestPath}.tmp.${process.pid}`;
    await fs.writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await fs.rename(tmpPath, this.manifestPath);
  }

  diveZipPath(duid: string): string {
    const safe = sanitizeDuid(duid);
    return path.join(this.divesDir, `${safe}.zip`);
  }

  /**
   * Saves a dive ZIP archive and updates `manifest.json` atomically.
   */
  async saveDive(duid: string, zipBytes: Buffer, metadata?: DiveMetadata): Promise<StoredDiveRecord> {
    await this.init();
    const safeDuid = sanitizeDuid(duid);
    const fileName = `${safeDuid}.zip`;
    const targetPath = path.join(this.divesDir, fileName);
    const tmpPath = `${targetPath}.tmp.${process.pid}`;

    await fs.writeFile(tmpPath, zipBytes);
    await fs.rename(tmpPath, targetPath);

    const record: StoredDiveRecord = {
      duid: safeDuid,
      fileName,
      sha256: sha256Hex(zipBytes),
      sizeBytes: zipBytes.length,
      backedUpAt: new Date().toISOString(),
      metadata: metadata ?? {
        duid: safeDuid,
        location: "---",
        diveDateTime: "",
        summary: "",
        dateTimeModified: new Date().toISOString().replace("T", " ").slice(0, 19),
        iconName: "no_deco_icon.png",
        photoPaths: [],
        flag: "0",
        diveId: "-1",
      },
    };

    const manifest = await this.loadManifest();
    manifest.dives[safeDuid] = record;
    await this.saveManifest(manifest);
    return record;
  }

  async readDiveZip(duid: string): Promise<Buffer> {
    const targetPath = this.diveZipPath(duid);
    return fs.readFile(targetPath);
  }

  async listDives(): Promise<StoredDiveRecord[]> {
    const manifest = await this.loadManifest();
    return Object.values(manifest.dives).sort((a, b) =>
      (a.metadata.diveDateTime || a.duid).localeCompare(b.metadata.diveDateTime || b.duid),
    );
  }

  /**
   * Determines whether a remote dive needs to be downloaded during an incremental backup.
   */
  async needsBackup(remote: DiveMetadata): Promise<boolean> {
    const safeDuid = sanitizeDuid(remote.duid);
    const manifest = await this.loadManifest();
    const existing = manifest.dives[safeDuid];
    if (!existing) {
      return true;
    }
    try {
      const stat = await fs.stat(this.diveZipPath(safeDuid));
      if (stat.size !== existing.sizeBytes) {
        return true;
      }
    } catch {
      return true;
    }
    if (
      remote.dateTimeModified &&
      existing.metadata.dateTimeModified &&
      remote.dateTimeModified !== existing.metadata.dateTimeModified
    ) {
      return true;
    }
    return false;
  }

  /**
   * Verifies every dive listed in `manifest.json` exists on disk and matches its SHA-256 digest.
   */
  async verifyAll(): Promise<VerifyResult[]> {
    const records = await this.listDives();
    const results: VerifyResult[] = [];
    for (const rec of records) {
      try {
        const bytes = await this.readDiveZip(rec.duid);
        if (bytes.length !== rec.sizeBytes) {
          results.push({
            duid: rec.duid,
            ok: false,
            reason: `size mismatch (expected ${rec.sizeBytes}, got ${bytes.length})`,
          });
          continue;
        }
        const actualHash = sha256Hex(bytes);
        if (actualHash !== rec.sha256) {
          results.push({
            duid: rec.duid,
            ok: false,
            reason: `sha256 mismatch (expected ${rec.sha256}, got ${actualHash})`,
          });
          continue;
        }
        results.push({ duid: rec.duid, ok: true });
      } catch (err) {
        results.push({
          duid: rec.duid,
          ok: false,
          reason: (err as Error).message,
        });
      }
    }
    return results;
  }
}
