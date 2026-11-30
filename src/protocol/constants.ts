/**
 * DiverLog+ Wi-Fi Sync Protocol constants.
 *
 * Derived from static analysis of DiverLog+ Android APK (`com.pelagicnet.diverlogplus` v1.4.10):
 * - `com.pelagicnet.diverlogplus.adddive.wifisync.SyncWifiService`
 * - `com.pelagicnet.diverlogplus.adddive.wifisync.NsdHelper`
 * - `com.pelagicnet.diverlogplus.common.AppCommon`
 */

export const MDNS_SERVICE_TYPE = "diverlog";
export const MDNS_SERVICE_PROTOCOL = "tcp";
export const MDNS_FULL_SERVICE_TYPE = "_diverlog._tcp.";

/**
 * Maximum raw ZIP payload bytes per chunk (`AppCommon.WIFI_SYNC_MAX_SIZE_SEND = 0x40000`).
 * Each chunk is hex-encoded inside JSON, doubling its wire size to ~512 KiB.
 */
export const WIFI_SYNC_MAX_CHUNK_BYTES = 0x40000; // 262,144 bytes (256 KiB)

/**
 * Maximum allowed single TCP frame size (16 MiB) to guard against malformed length prefixes.
 */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * Default socket read/response timeout in milliseconds.
 * Note: Dive export/import on mobile can take several seconds for dives with photos.
 */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Wire command keys from `SyncWifiService`.
 */
export const SyncCommand = {
  FAIL: "0x00000000",
  CHECK: "0x00000001",
  DONE: "0x00000010",
  EXIT: "0x00000100",
  HANDSHAKE: "0x00001000",
  GET_LIST_OF_DIVE: "0x00010000",
  DISCONNECT: "0x99999999",
  I_AM_COMPRESSING_THE_DIVES: "CMD_I_AM_COMPRESSING_THE_DIVES",
  I_WANT_RECEIVE_THIS_DIVE: "CMD_I_WANT_RECEIVE_THIS_DIVE",
  I_WANT_SEND_YOU_LIST_OF_DIVE: "CMD_I_WANT_SEND_YOU_LIST_OF_DIVE",
  I_WANT_SEND_YOU_THIS_DIVE: "CMD_I_WANT_SEND_YOU_THIS_DIVE",
  I_WANT_STOP_HERE_BECAUSE_I_AM_BUSY: "CMD_I_WANT_STOP_HERE_BECAUSE_I_AM_BUSY",
} as const;

export type SyncCommandValue = (typeof SyncCommand)[keyof typeof SyncCommand];
