import { randomInt } from "node:crypto";
import net from "node:net";
import os from "node:os";
import { advertiseServer, type AdvertisedServiceHandle } from "../discovery/mdns.js";
import { SyncCommand, WIFI_SYNC_MAX_CHUNK_BYTES } from "../protocol/constants.js";
import {
  decodeHexChunk,
  encodeFrame,
  encodeHexChunk,
  FrameDecoder,
} from "../protocol/framing.js";
import {
  buildDoneResponse,
  buildExitMessage,
  buildFailResponse,
  parseChunkTuple,
  parseEnvelope,
  toDiveMetadataTuple,
  type WireEnvelope,
} from "../protocol/messages.js";
import { type BackupStore, sanitizeDuid } from "../storage/backupStore.js";

export interface SyncServerOptions {
  store: BackupStore;
  port?: number;
  host?: string;
  passcode?: string;
  deviceName?: string;
  advertiseMdns?: boolean;
  chunkSizeBytes?: number;
  onLog?: (message: string) => void;
}

interface UploadAccumulator {
  fileName: string;
  totalBytes: number;
  chunks: Buffer[];
  receivedBytes: number;
}

interface DownloadState {
  duid: string;
  zipBytes: Buffer;
  offset: number;
}

/**
 * Generates a 6-digit numeric passcode (`100000`–`999999`), matching
 * `MobileSyncServerActivity.onCreate`: `new Random().nextInt(900000) + 100000`.
 */
export function generatePasscode(): string {
  return String(randomInt(100_000, 1_000_000));
}

/**
 * DiverLog+ Wi-Fi Sync TCP Server.
 *
 * Emulates DiverLog+ PC / Mobile Server (`MobileSyncServerActivity`):
 * - Accepts connections from DiverLog+ in "Sync with PC" or "Sync with Mobile -> Client" mode
 *   (as well as `DiveSyncClient`).
 * - Serves locally backed-up dives on `CMD_GET_LIST_OF_DIVE` / `CMD_I_WANT_RECEIVE_THIS_DIVE`.
 * - Receives dives uploaded from the phone on `CMD_I_WANT_SEND_YOU_THIS_DIVE` and persists them
 *   in the local `BackupStore`.
 */
export class DiveSyncServer {
  readonly passcode: string;
  readonly deviceName: string;
  private readonly store: BackupStore;
  private readonly requestedPort: number;
  private readonly host: string;
  private readonly advertiseMdns: boolean;
  private readonly chunkSizeBytes: number;
  private readonly onLog: (message: string) => void;

  private server: net.Server | null = null;
  private mdnsHandle: AdvertisedServiceHandle | null = null;
  private boundPort = 0;
  private readonly activeSockets = new Set<net.Socket>();

  constructor(options: SyncServerOptions) {
    this.store = options.store;
    this.requestedPort = options.port ?? 0;
    this.host = options.host ?? "0.0.0.0";
    this.passcode = options.passcode ?? generatePasscode();
    this.deviceName = options.deviceName ?? os.hostname();
    this.advertiseMdns = options.advertiseMdns ?? true;
    this.chunkSizeBytes = options.chunkSizeBytes ?? WIFI_SYNC_MAX_CHUNK_BYTES;
    this.onLog = options.onLog ?? (() => {});
  }

  get port(): number {
    return this.boundPort;
  }

  async start(): Promise<{ port: number; passcode: string; deviceName: string }> {
    if (this.server) {
      throw new Error("Server is already running");
    }
    await this.store.init();

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to determine bound TCP port");
    }

    this.server = server;
    this.boundPort = address.port;

    if (this.advertiseMdns) {
      this.mdnsHandle = advertiseServer(this.deviceName, this.boundPort);
    }

    this.onLog(
      `Server "${this.deviceName}" listening on ${this.host}:${this.boundPort} (passcode: ${this.passcode})`,
    );

    return {
      port: this.boundPort,
      passcode: this.passcode,
      deviceName: this.deviceName,
    };
  }

  async stop(): Promise<void> {
    if (this.mdnsHandle) {
      await this.mdnsHandle.stop();
      this.mdnsHandle = null;
    }

    for (const sock of this.activeSockets) {
      try {
        sock.write(encodeFrame(buildExitMessage(this.deviceName)));
      } catch {
        // ignore
      }
      sock.destroy();
    }
    this.activeSockets.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    this.boundPort = 0;
  }

  private handleConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    this.activeSockets.add(socket);

    const decoder = new FrameDecoder();
    let authenticated = false;
    let clientName = "Unknown";
    let uploadAcc: UploadAccumulator | null = null;
    let downloadState: DownloadState | null = null;
    let processing = Promise.resolve();

    const sendJson = (json: string): void => {
      if (!socket.destroyed) {
        socket.write(encodeFrame(json));
      }
    };

    const handleEnvelope = async (env: WireEnvelope): Promise<void> => {
      const msg = env.message;

      if (SyncCommand.HANDSHAKE in msg) {
        const provided = String(msg[SyncCommand.HANDSHAKE] ?? "");
        if (provided !== this.passcode) {
          this.onLog(`Rejected handshake from "${env.from}": invalid passcode`);
          sendJson(buildFailResponse(this.deviceName, SyncCommand.HANDSHAKE));
          return;
        }
        authenticated = true;
        clientName = env.from;
        this.onLog(`Client "${clientName}" authenticated`);
        sendJson(buildDoneResponse(this.deviceName, SyncCommand.HANDSHAKE));
        return;
      }

      if (SyncCommand.EXIT in msg) {
        this.onLog(`Client "${clientName}" disconnected cleanly`);
        socket.end();
        return;
      }

      if (!authenticated) {
        sendJson(buildFailResponse(this.deviceName, SyncCommand.HANDSHAKE));
        return;
      }

      if (SyncCommand.GET_LIST_OF_DIVE in msg) {
        const dives = await this.store.listDives();
        const data: Record<string, unknown[]> = {};
        for (const rec of dives) {
          data[rec.duid] = toDiveMetadataTuple(rec.metadata);
        }
        sendJson(buildDoneResponse(this.deviceName, SyncCommand.GET_LIST_OF_DIVE, data));
        return;
      }

      if (SyncCommand.I_WANT_SEND_YOU_LIST_OF_DIVE in msg) {
        sendJson(buildDoneResponse(this.deviceName, SyncCommand.I_WANT_SEND_YOU_LIST_OF_DIVE));
        return;
      }

      if (SyncCommand.I_WANT_SEND_YOU_THIS_DIVE in msg) {
        const chunk = parseChunkTuple(msg[SyncCommand.I_WANT_SEND_YOU_THIS_DIVE]);
        const bytes = decodeHexChunk(chunk.hexData);

        if (!uploadAcc) {
          uploadAcc = {
            fileName: chunk.duidOrFileName,
            totalBytes: chunk.totalBytes,
            chunks: [],
            receivedBytes: 0,
          };
        }

        uploadAcc.chunks.push(bytes);
        uploadAcc.receivedBytes += bytes.length;

        if (chunk.isLast) {
          const fullZip = Buffer.concat(uploadAcc.chunks, uploadAcc.receivedBytes);
          const safeDuid = sanitizeDuid(uploadAcc.fileName);
          uploadAcc = null;
          await this.store.saveDive(safeDuid, fullZip);
          this.onLog(`Received and saved dive ${safeDuid} (${fullZip.length} bytes) from "${clientName}"`);
        }

        sendJson(buildDoneResponse(this.deviceName, SyncCommand.I_WANT_SEND_YOU_THIS_DIVE));
        return;
      }

      if (SyncCommand.I_WANT_RECEIVE_THIS_DIVE in msg) {
        const requestedDuid = String(msg[SyncCommand.I_WANT_RECEIVE_THIS_DIVE] ?? "");
        if (!requestedDuid) {
          socket.end();
          return;
        }

        if (!downloadState || downloadState.duid !== requestedDuid) {
          let zipBytes: Buffer;
          try {
            zipBytes = await this.store.readDiveZip(requestedDuid);
          } catch {
            sendJson(buildFailResponse(this.deviceName, SyncCommand.I_WANT_RECEIVE_THIS_DIVE));
            return;
          }
          downloadState = {
            duid: requestedDuid,
            zipBytes,
            offset: 0,
          };
        }

        const start = downloadState.offset;
        const end = Math.min(start + this.chunkSizeBytes, downloadState.zipBytes.length);
        const slice = downloadState.zipBytes.subarray(start, end);
        const isLast = end >= downloadState.zipBytes.length;
        const totalBytes = downloadState.zipBytes.length;

        downloadState.offset = end;
        if (isLast) {
          this.onLog(`Sent dive ${requestedDuid} (${totalBytes} bytes) to "${clientName}"`);
          downloadState = null;
        }

        sendJson(
          buildDoneResponse(this.deviceName, SyncCommand.I_WANT_RECEIVE_THIS_DIVE, [
            requestedDuid,
            encodeHexChunk(slice),
            isLast ? "1" : "0",
            String(totalBytes),
          ]),
        );
      }
    };

    socket.on("data", (chunk: Buffer) => {
      processing = processing
        .then(async () => {
          const frames = decoder.push(chunk);
          for (const frame of frames) {
            if (frame.length === 0) {
              continue;
            }
            const env = parseEnvelope(frame);
            await handleEnvelope(env);
          }
        })
        .catch((err) => {
          this.onLog(`Session error with "${clientName}": ${(err as Error).message}`);
          socket.destroy();
        });
    });

    socket.on("close", () => {
      this.activeSockets.delete(socket);
    });

    socket.on("error", () => {
      this.activeSockets.delete(socket);
    });
  }
}
