import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SyncCommand } from "../protocol/constants.js";
import {
  decodeHexChunk,
  encodeFrame,
  encodeHexChunk,
  FrameDecoder,
} from "../protocol/framing.js";
import {
  buildHandshakeRequest,
  parseChunkTuple,
  parseDiveListData,
  parseEnvelope,
  toDiveMetadataTuple,
} from "../protocol/messages.js";

describe("protocol framing", () => {
  it("encodes and decodes 4-byte little-endian length-prefixed frames", () => {
    const payload = buildHandshakeRequest("TestPC", "123456");
    const frame = encodeFrame(payload);

    assert.equal(frame.readUInt32LE(0), Buffer.byteLength(payload, "utf8"));

    const decoder = new FrameDecoder();
    const out = decoder.push(frame);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.toString("utf8"), payload);
    assert.equal(decoder.pendingBytes, 0);
  });

  it("handles byte-by-byte fragmented TCP chunks and coalesced frames", () => {
    const f1 = encodeFrame(JSON.stringify({ from: "A", message: { a: 1 } }));
    const f2 = encodeFrame(JSON.stringify({ from: "B", message: { b: 2 } }));
    const combined = Buffer.concat([f1, f2]);

    const decoder = new FrameDecoder();
    const received: string[] = [];
    for (let i = 0; i < combined.length; i++) {
      const frames = decoder.push(combined.subarray(i, i + 1));
      for (const f of frames) {
        received.push(f.toString("utf8"));
      }
    }

    assert.equal(received.length, 2);
    assert.deepEqual(JSON.parse(received[0]!), { from: "A", message: { a: 1 } });
    assert.deepEqual(JSON.parse(received[1]!), { from: "B", message: { b: 2 } });
  });

  it("rejects frames exceeding maxFrameBytes", () => {
    const decoder = new FrameDecoder(64);
    const badHeader = Buffer.alloc(4);
    badHeader.writeUInt32LE(1024, 0);
    assert.throws(() => decoder.push(badHeader), /exceeds max allowed/);
  });

  it("encodes uppercase hex and decodes both plain and iOS-formatted hex strings", () => {
    const raw = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xde, 0xad, 0xbe, 0xef]);
    const hex = encodeHexChunk(raw);
    assert.equal(hex, "504B0304DEADBEEF");
    assert.deepEqual(decodeHexChunk(hex), raw);
    assert.deepEqual(decodeHexChunk("<504b0304 deadbeef>"), raw);
    assert.throws(() => decodeHexChunk("ZZZ"), /Invalid hex/);
  });
});

describe("protocol messages", () => {
  it("strips <diverlog_wifisync_communication> marker from peer name", () => {
    const env = parseEnvelope(
      JSON.stringify({
        from: "Pixel 11 Pro<diverlog_wifisync_communication>extra",
        message: { [SyncCommand.DONE]: SyncCommand.HANDSHAKE },
      }),
    );
    assert.equal(env.from, "Pixel 11 Pro");
    assert.equal(env.message[SyncCommand.DONE], SyncCommand.HANDSHAKE);
  });

  it("round-trips DiveMetadata 8-tuples", () => {
    const rawData = {
      "1234_99999_20261129143000_42": [
        "Monterey, CA",
        "2026-11-29 14:30:00",
        "[32% Nitrox] SI: 01:15, BT: 48 min MD: 18.50 M",
        "2026-11-29 16:00:00",
        "no_deco_icon.png",
        ["photo1.jpg"],
        "0",
        "42",
      ],
    };

    const map = parseDiveListData(rawData);
    assert.equal(map.size, 1);
    const dive = map.get("1234_99999_20261129143000_42")!;
    assert.equal(dive.location, "Monterey, CA");
    assert.equal(dive.diveId, "42");
    assert.deepEqual(dive.photoPaths, ["photo1.jpg"]);
    assert.deepEqual(toDiveMetadataTuple(dive), rawData["1234_99999_20261129143000_42"]);
  });

  it("parses chunk tuples cleanly", () => {
    const parsed = parseChunkTuple(["DUID_1", "AABBCC", "1", "3"]);
    assert.equal(parsed.duidOrFileName, "DUID_1");
    assert.equal(parsed.hexData, "AABBCC");
    assert.equal(parsed.isLast, true);
    assert.equal(parsed.totalBytes, 3);
  });
});
