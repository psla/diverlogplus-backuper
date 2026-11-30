import { SyncCommand } from "./constants.js";

/**
 * Metadata entry for a dive returned by `CMD_GET_LIST_OF_DIVE`.
 *
 * Wire tuple format from `SyncWifiService.getListFileOnServer()`:
 * `[location, diveDateTime, summary, dateTimeModified, iconName, photoPaths, "0", diveId]`
 */
export interface DiveMetadata {
  duid: string;
  location: string;
  diveDateTime: string;
  summary: string;
  dateTimeModified: string;
  iconName: string;
  photoPaths: string[];
  flag: string;
  diveId: string;
}

export interface WireEnvelope {
  from: string;
  message: Record<string, unknown>;
}

export interface DiveChunkPayload {
  duidOrFileName: string;
  hexData: string;
  isLast: boolean;
  totalBytes: number;
}

export function buildEnvelope(from: string, message: Record<string, unknown>): string {
  return JSON.stringify({ from, message });
}

export function buildHandshakeRequest(from: string, passcode: string): string {
  return buildEnvelope(from, { [SyncCommand.HANDSHAKE]: passcode });
}

export function buildGetDiveListRequest(from: string): string {
  return buildEnvelope(from, { [SyncCommand.GET_LIST_OF_DIVE]: "" });
}

export function buildRequestDiveMessage(from: string, duid: string): string {
  return buildEnvelope(from, { [SyncCommand.I_WANT_RECEIVE_THIS_DIVE]: duid });
}

export function buildSendDiveListRequest(from: string, payload: unknown = ""): string {
  return buildEnvelope(from, { [SyncCommand.I_WANT_SEND_YOU_LIST_OF_DIVE]: payload });
}

export function buildSendDiveChunkRequest(
  from: string,
  fileName: string,
  hexData: string,
  isLast: boolean,
  totalBytes: number,
): string {
  return buildEnvelope(from, {
    [SyncCommand.I_WANT_SEND_YOU_THIS_DIVE]: [
      fileName,
      hexData,
      isLast ? "1" : "0",
      String(totalBytes),
    ],
  });
}

export function buildDoneResponse(
  from: string,
  completedCommand: string,
  data?: unknown,
): string {
  const message: Record<string, unknown> = {
    [SyncCommand.DONE]: completedCommand,
  };
  if (data !== undefined) {
    message["DATA"] = data;
  }
  return buildEnvelope(from, message);
}

export function buildFailResponse(from: string, failedCommand: string): string {
  return buildEnvelope(from, { [SyncCommand.FAIL]: failedCommand });
}

export function buildExitMessage(from: string): string {
  return buildEnvelope(from, { [SyncCommand.EXIT]: "" });
}

export function parseEnvelope(raw: Buffer | string): WireEnvelope {
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON message from peer: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object envelope");
  }
  const obj = parsed as Record<string, unknown>;
  const message = obj["message"];
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    throw new Error("Missing or invalid 'message' object in envelope");
  }
  const rawFrom = typeof obj["from"] === "string" ? obj["from"] : "Unknown";
  const markerIdx = rawFrom.indexOf("<diverlog_wifisync_communication>");
  const from = markerIdx >= 0 ? rawFrom.slice(0, markerIdx) : rawFrom;
  return {
    from,
    message: message as Record<string, unknown>,
  };
}

export function parseDiveMetadataTuple(duid: string, tuple: unknown): DiveMetadata {
  if (!Array.isArray(tuple)) {
    return {
      duid,
      location: "---",
      diveDateTime: "",
      summary: "",
      dateTimeModified: "",
      iconName: "no_deco_icon.png",
      photoPaths: [],
      flag: "0",
      diveId: "-1",
    };
  }
  const strAt = (idx: number, fallback = ""): string => {
    const v = tuple[idx];
    return typeof v === "string" ? v : v != null ? String(v) : fallback;
  };
  const photosRaw = tuple[5];
  const photoPaths = Array.isArray(photosRaw)
    ? photosRaw.filter((x): x is string => typeof x === "string")
    : [];

  return {
    duid,
    location: strAt(0, "---"),
    diveDateTime: strAt(1, ""),
    summary: strAt(2, ""),
    dateTimeModified: strAt(3, ""),
    iconName: strAt(4, "no_deco_icon.png"),
    photoPaths,
    flag: strAt(6, "0"),
    diveId: strAt(7, "-1"),
  };
}

export function toDiveMetadataTuple(meta: DiveMetadata): unknown[] {
  return [
    meta.location || "---",
    meta.diveDateTime || "",
    meta.summary || "",
    meta.dateTimeModified || "",
    meta.iconName || "no_deco_icon.png",
    meta.photoPaths ?? [],
    meta.flag || "0",
    meta.diveId || "-1",
  ];
}

export function parseDiveListData(data: unknown): Map<string, DiveMetadata> {
  const result = new Map<string, DiveMetadata>();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return result;
  }
  for (const [duid, tuple] of Object.entries(data as Record<string, unknown>)) {
    result.set(duid, parseDiveMetadataTuple(duid, tuple));
  }
  return result;
}

export function parseChunkTuple(tuple: unknown): DiveChunkPayload {
  if (!Array.isArray(tuple) || tuple.length < 4) {
    throw new Error("Invalid dive chunk DATA array (expected 4 elements)");
  }
  const duidOrFileName = String(tuple[0] ?? "");
  const hexData = String(tuple[1] ?? "");
  const isLastFlag = String(tuple[2] ?? "0");
  const totalBytes = Number.parseInt(String(tuple[3] ?? "0"), 10);

  if (!Number.isFinite(totalBytes) || totalBytes < 0) {
    throw new Error(`Invalid totalBytes in dive chunk: ${String(tuple[3])}`);
  }

  return {
    duidOrFileName,
    hexData,
    isLast: isLastFlag === "1",
    totalBytes,
  };
}
