import net from "node:net";
import os from "node:os";
import {
  DEFAULT_TIMEOUT_MS,
  SyncCommand,
  WIFI_SYNC_MAX_CHUNK_BYTES,
} from "../protocol/constants.js";
import {
  decodeHexChunk,
  encodeFrame,
  encodeHexChunk,
  FrameDecoder,
} from "../protocol/framing.js";
import {
  buildExitMessage,
  buildGetDiveListRequest,
  buildHandshakeRequest,
  buildRequestDiveMessage,
  buildSendDiveChunkRequest,
  buildSendDiveListRequest,
  type DiveMetadata,
  parseChunkTuple,
  parseDiveListData,
  parseEnvelope,
  type WireEnvelope,
} from "../protocol/messages.js";
import type { BackupStore, StoredDiveRecord } from "../storage/backupStore.js";

export interface SyncClientOptions {
  host: string;
  port: number;
  passcode: string;
  deviceName?: string;
  timeoutMs?: number;
  chunkSizeBytes?: number;
}

export interface TransferProgress {
  duid: string;
  bytesTransferred: number;
  totalBytes: number;
}

export interface BackupSummary {
  remoteCount: number;
  downloaded: string[];
  skipped: string[];
  failed: Array<{ duid: string; error: string }>;
}

export interface RestoreSummary {
  uploaded: string[];
  failed: Array<{ duid: string; error: string }>;
}

export interface BackupOptions {
  force?: boolean;
  duids?: string[];
  onDiveStart?: (meta: DiveMetadata, index: number, total: number) => void;
  onDiveProgress?: (progress: TransferProgress) => void;
  onDiveComplete?: (record: StoredDiveRecord) => void;
  onDiveSkipped?: (meta: DiveMetadata) => void;
}

export interface RestoreOptions {
  duids?: string[];
  onDiveStart?: (record: StoredDiveRecord, index: number, total: number) => void;
  onDiveProgress?: (progress: TransferProgress) => void;
  onDiveComplete?: (record: StoredDiveRecord) => void;
}

interface PendingWaiter {
  resolve: (env: WireEnvelope) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * DiverLog+ Wi-Fi Sync TCP Client.
 *
 * Connects to a DiverLog+ server (e.g., phone in "Sync with Mobile -> Server" mode,
 * or another `DiveSyncServer` instance) and performs handshake, dive listing,
 * download (backup), and upload (restore).
 */
export class DiveSyncClient {
  private readonly host: string;
  private readonly port: number;
  private readonly passcode: string;
  private readonly deviceName: string;
  private readonly timeoutMs: number;
  private readonly chunkSizeBytes: number;

  private socket: net.Socket | null = null;
  private readonly decoder = new FrameDecoder();
  private readonly incomingQueue: WireEnvelope[] = [];
  private waiter: PendingWaiter | null = null;
  private connectedServerName: string | null = null;
  private closedError: Error | null = null;

  constructor(options: SyncClientOptions) {
    this.host = options.host;
    this.port = options.port;
    this.passcode = options.passcode;
    this.deviceName = options.deviceName ?? os.hostname();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.chunkSizeBytes = options.chunkSizeBytes ?? WIFI_SYNC_MAX_CHUNK_BYTES;
  }

  get serverName(): string | null {
    return this.connectedServerName;
  }

  async connect(): Promise<string> {
    if (this.socket) {
      throw new Error("Client is already connected");
    }
    this.closedError = null;
    this.decoder.reset();
    this.incomingQueue.length = 0;

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      const connectTimer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out connecting to ${this.host}:${this.port} after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      sock.once("connect", () => {
        clearTimeout(connectTimer);
        this.socket = sock;
        sock.setNoDelay(true);
        this.attachSocketListeners(sock);
        resolve();
      });

      sock.once("error", (err) => {
        clearTimeout(connectTimer);
        reject(new Error(`Failed to connect to ${this.host}:${this.port}: ${err.message}`));
      });
    });

    return this.handshake();
  }

  private attachSocketListeners(sock: net.Socket): void {
    sock.on("data", (chunk: Buffer) => {
      try {
        const frames = this.decoder.push(chunk);
        for (const frame of frames) {
          if (frame.length === 0) {
            continue;
          }
          const envelope = parseEnvelope(frame);
          this.deliverEnvelope(envelope);
        }
      } catch (err) {
        this.failPending(err instanceof Error ? err : new Error(String(err)));
      }
    });

    sock.on("error", (err) => {
      this.closedError = err;
      this.failPending(err);
    });

    sock.on("close", () => {
      const err = this.closedError ?? new Error("Connection closed by remote peer");
      this.closedError = err;
      this.socket = null;
      this.failPending(err);
    });
  }

  private deliverEnvelope(env: WireEnvelope): void {
    if (this.waiter) {
      const current = this.waiter;
      this.waiter = null;
      clearTimeout(current.timer);
      current.resolve(env);
    } else {
      this.incomingQueue.push(env);
    }
  }

  private failPending(err: Error): void {
    if (this.waiter) {
      const current = this.waiter;
      this.waiter = null;
      clearTimeout(current.timer);
      current.reject(err);
    }
  }

  private async sendRaw(jsonText: string): Promise<void> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("Not connected to DiverLog+ server");
    }
    const frame = encodeFrame(jsonText);
    await new Promise<void>((resolve, reject) => {
      this.socket!.write(frame, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  private async receiveNext(): Promise<WireEnvelope> {
    if (this.incomingQueue.length > 0) {
      return this.incomingQueue.shift()!;
    }
    if (this.closedError) {
      throw this.closedError;
    }
    if (!this.socket || this.socket.destroyed) {
      throw new Error("Connection closed");
    }
    if (this.waiter) {
      throw new Error("Concurrent receiveNext() calls are not supported");
    }
    return new Promise<WireEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error(`Timed out waiting for server response after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }

  private async sendAndReceive(jsonText: string): Promise<WireEnvelope> {
    await this.sendRaw(jsonText);
    // Skip any transient "compressing dives" status frames if sent by peer
    while (true) {
      const env = await this.receiveNext();
      if (env.message[SyncCommand.DONE] === SyncCommand.I_AM_COMPRESSING_THE_DIVES) {
        continue;
      }
      if (SyncCommand.EXIT in env.message) {
        throw new Error(`Remote server (${env.from}) requested disconnect`);
      }
      return env;
    }
  }

  private async handshake(): Promise<string> {
    const resp = await this.sendAndReceive(
      buildHandshakeRequest(this.deviceName, this.passcode),
    );
    if (resp.message[SyncCommand.FAIL] === SyncCommand.HANDSHAKE) {
      await this.closeSocketOnly();
      throw new Error("Handshake failed: invalid passcode");
    }
    if (resp.message[SyncCommand.DONE] !== SyncCommand.HANDSHAKE) {
      await this.closeSocketOnly();
      throw new Error(`Unexpected handshake response: ${JSON.stringify(resp.message)}`);
    }
    this.connectedServerName = resp.from;
    return resp.from;
  }

  /**
   * Lists all dives currently available on the remote DiverLog+ server.
   */
  async listDives(): Promise<Map<string, DiveMetadata>> {
    const resp = await this.sendAndReceive(buildGetDiveListRequest(this.deviceName));
    if (resp.message[SyncCommand.DONE] !== SyncCommand.GET_LIST_OF_DIVE) {
      throw new Error(`Unexpected dive list response: ${JSON.stringify(resp.message)}`);
    }
    return parseDiveListData(resp.message["DATA"]);
  }

  /**
   * Downloads a single dive ZIP archive by its DUID from the remote server.
   */
  async downloadDive(
    duid: string,
    onProgress?: (progress: TransferProgress) => void,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let expectedTotalBytes: number | null = null;

    while (true) {
      const resp = await this.sendAndReceive(buildRequestDiveMessage(this.deviceName, duid));
      if (resp.message[SyncCommand.FAIL] !== undefined) {
        throw new Error(`Server failed while exporting dive ${duid}: ${JSON.stringify(resp.message)}`);
      }
      if (resp.message[SyncCommand.DONE] !== SyncCommand.I_WANT_RECEIVE_THIS_DIVE) {
        throw new Error(`Unexpected dive chunk response for ${duid}: ${JSON.stringify(resp.message)}`);
      }

      const chunkPayload = parseChunkTuple(resp.message["DATA"]);
      const bytes = decodeHexChunk(chunkPayload.hexData);

      if (expectedTotalBytes === null) {
        expectedTotalBytes = chunkPayload.totalBytes;
      }

      chunks.push(bytes);
      receivedBytes += bytes.length;

      onProgress?.({
        duid,
        bytesTransferred: receivedBytes,
        totalBytes: expectedTotalBytes,
      });

      if (chunkPayload.isLast) {
        break;
      }
    }

    const fullZip = Buffer.concat(chunks, receivedBytes);
    if (expectedTotalBytes !== null && fullZip.length !== expectedTotalBytes) {
      throw new Error(
        `Size mismatch for dive ${duid}: expected ${expectedTotalBytes} bytes, received ${fullZip.length} bytes`,
      );
    }
    return fullZip;
  }

  /**
   * Uploads a single dive ZIP archive to the remote DiverLog+ server.
   *
   * Note: DiverLog+ expects the archive to contain `<duid>.zxu` (and any referenced photos)
   * and imports it automatically upon receiving the final chunk (`isLast = "1"`).
   */
  async uploadDive(
    fileName: string,
    zipBytes: Buffer,
    onProgress?: (progress: TransferProgress) => void,
  ): Promise<void> {
    const normalizedName = fileName.endsWith(".zip") ? fileName : `${fileName}.zip`;
    const duid = normalizedName.replace(/\.zip$/i, "");

    if (zipBytes.length === 0) {
      throw new Error(`Cannot upload empty ZIP archive for ${normalizedName}`);
    }

    // Optional preamble matching DiverLog+ client flow
    const listAck = await this.sendAndReceive(buildSendDiveListRequest(this.deviceName, ""));
    if (listAck.message[SyncCommand.DONE] !== SyncCommand.I_WANT_SEND_YOU_LIST_OF_DIVE) {
      throw new Error(`Unexpected send-list ACK: ${JSON.stringify(listAck.message)}`);
    }

    let offset = 0;
    while (offset < zipBytes.length) {
      const end = Math.min(offset + this.chunkSizeBytes, zipBytes.length);
      const slice = zipBytes.subarray(offset, end);
      const isLast = end >= zipBytes.length;

      const ack = await this.sendAndReceive(
        buildSendDiveChunkRequest(
          this.deviceName,
          normalizedName,
          encodeHexChunk(slice),
          isLast,
          zipBytes.length,
        ),
      );

      if (ack.message[SyncCommand.DONE] !== SyncCommand.I_WANT_SEND_YOU_THIS_DIVE) {
        throw new Error(
          `Unexpected upload ACK for ${normalizedName} at offset ${offset}: ${JSON.stringify(ack.message)}`,
        );
      }

      offset = end;
      onProgress?.({
        duid,
        bytesTransferred: offset,
        totalBytes: zipBytes.length,
      });
    }
  }

  /**
   * Performs an incremental (or forced full) backup from the remote server into a local `BackupStore`.
   */
  async backupToStore(store: BackupStore, options: BackupOptions = {}): Promise<BackupSummary> {
    await store.init();
    const remoteMap = await this.listDives();
    const filterSet = options.duids && options.duids.length > 0 ? new Set(options.duids) : null;

    const selected = Array.from(remoteMap.values()).filter((meta) =>
      filterSet ? filterSet.has(meta.duid) : true,
    );

    const summary: BackupSummary = {
      remoteCount: remoteMap.size,
      downloaded: [],
      skipped: [],
      failed: [],
    };

    for (let i = 0; i < selected.length; i++) {
      const meta = selected[i]!;
      const needs = options.force ? true : await store.needsBackup(meta);
      if (!needs) {
        summary.skipped.push(meta.duid);
        options.onDiveSkipped?.(meta);
        continue;
      }

      options.onDiveStart?.(meta, i + 1, selected.length);
      try {
        const zipBytes = await this.downloadDive(meta.duid, options.onDiveProgress);
        const record = await store.saveDive(meta.duid, zipBytes, meta);
        summary.downloaded.push(meta.duid);
        options.onDiveComplete?.(record);
      } catch (err) {
        summary.failed.push({
          duid: meta.duid,
          error: (err as Error).message,
        });
      }
    }

    return summary;
  }

  /**
   * Restores backed-up dives from a local `BackupStore` to the remote DiverLog+ server.
   */
  async restoreFromStore(store: BackupStore, options: RestoreOptions = {}): Promise<RestoreSummary> {
    const records = await store.listDives();
    const filterSet = options.duids && options.duids.length > 0 ? new Set(options.duids) : null;
    const selected = records.filter((rec) => (filterSet ? filterSet.has(rec.duid) : true));

    const summary: RestoreSummary = {
      uploaded: [],
      failed: [],
    };

    for (let i = 0; i < selected.length; i++) {
      const rec = selected[i]!;
      options.onDiveStart?.(rec, i + 1, selected.length);
      try {
        const zipBytes = await store.readDiveZip(rec.duid);
        await this.uploadDive(rec.fileName, zipBytes, options.onDiveProgress);
        summary.uploaded.push(rec.duid);
        options.onDiveComplete?.(rec);
      } catch (err) {
        summary.failed.push({
          duid: rec.duid,
          error: (err as Error).message,
        });
      }
    }

    return summary;
  }

  /**
   * Sends a graceful `CMD_EXIT` notification and closes the TCP connection.
   */
  async disconnect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      try {
        await this.sendRaw(buildExitMessage(this.deviceName));
      } catch {
        // Ignore write errors during shutdown
      }
    }
    await this.closeSocketOnly();
  }

  private async closeSocketOnly(): Promise<void> {
    const sock = this.socket;
    this.socket = null;
    if (!sock || sock.destroyed) {
      return;
    }
    await new Promise<void>((resolve) => {
      sock.once("close", () => resolve());
      sock.end();
      const t = setTimeout(() => {
        sock.destroy();
        resolve();
      }, 500);
      t.unref?.();
    });
  }
}
