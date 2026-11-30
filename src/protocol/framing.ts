import { MAX_FRAME_BYTES } from "./constants.js";

/**
 * Encodes a UTF-8 JSON string into a DiverLog+ TCP frame:
 * `[4-byte little-endian uint32 byteLength][UTF-8 payload bytes]`
 *
 * Matches `Utilities.convertToByteCMD` and `Utilities.intToBytes`.
 */
export function encodeFrame(payload: string | Buffer): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  if (body.length > MAX_FRAME_BYTES) {
    throw new Error(`Frame payload (${body.length} bytes) exceeds max allowed (${MAX_FRAME_BYTES} bytes)`);
  }
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

/**
 * Streaming decoder for DiverLog+ 4-byte little-endian length-prefixed frames.
 * Handles arbitrary TCP segmentation and coalesced frames safely.
 */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number = MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  /**
   * Feeds incoming TCP bytes and returns all complete frames decoded so far.
   */
  push(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) {
      return [];
    }
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;

    const frames: Buffer[] = [];

    while (this.bufferedBytes >= 4) {
      const header = this.peek(4);
      const length = header.readUInt32LE(0);

      if (length === 0) {
        this.consume(4);
        frames.push(Buffer.alloc(0));
        continue;
      }

      if (length > this.maxFrameBytes) {
        this.reset();
        throw new Error(`Incoming frame length ${length} exceeds max allowed ${this.maxFrameBytes} bytes`);
      }

      if (this.bufferedBytes < 4 + length) {
        break;
      }

      this.consume(4);
      frames.push(this.consume(length));
    }

    return frames;
  }

  reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
  }

  get pendingBytes(): number {
    return this.bufferedBytes;
  }

  private peek(count: number): Buffer {
    if (this.chunks.length === 1 && this.chunks[0]!.length >= count) {
      return this.chunks[0]!.subarray(0, count);
    }
    const merged = Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [merged];
    return merged.subarray(0, count);
  }

  private consume(count: number): Buffer {
    if (this.chunks.length === 0) {
      return Buffer.alloc(0);
    }
    if (this.chunks[0]!.length === count) {
      const exact = this.chunks.shift()!;
      this.bufferedBytes -= count;
      return exact;
    }
    if (this.chunks[0]!.length > count) {
      const head = this.chunks[0]!;
      const out = Buffer.from(head.subarray(0, count));
      this.chunks[0] = head.subarray(count);
      this.bufferedBytes -= count;
      return out;
    }
    const merged = Buffer.concat(this.chunks, this.bufferedBytes);
    const out = Buffer.from(merged.subarray(0, count));
    const remainder = merged.subarray(count);
    this.chunks = remainder.length > 0 ? [remainder] : [];
    this.bufferedBytes = remainder.length;
    return out;
  }
}

/**
 * Encodes raw bytes to uppercase hex string, matching `Utilities.bytesArrayToHexString`.
 */
export function encodeHexChunk(bytes: Buffer): string {
  return bytes.toString("hex").toUpperCase();
}

/**
 * Decodes hex string to raw bytes, stripping `<`, `>`, and spaces just like
 * `Utilities.hexStringToByteArray` (which handles iOS `NSData.description` formatting).
 */
export function decodeHexChunk(hex: string): Buffer {
  const cleaned = hex.replace(/[<>\s]/g, "");
  if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(cleaned)) {
    throw new Error(`Invalid hex payload (length ${cleaned.length})`);
  }
  return Buffer.from(cleaned, "hex");
}
