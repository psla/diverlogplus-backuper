import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCliArgs } from "../cli/index.js";

describe("CLI argument parsing", () => {
  it("parses backup flags including repeatable --duid", () => {
    const parsed = parseCliArgs([
      "backup",
      "--dir",
      "./dives",
      "--host",
      "192.0.2.10",
      "--port",
      "45123",
      "--passcode",
      "123456",
      "--force",
      "--duid",
      "DUID_A",
      "--duid",
      "DUID_B",
    ]);

    assert.equal(parsed.command, "backup");
    assert.equal(parsed.opts.dir, "./dives");
    assert.equal(parsed.opts.host, "192.0.2.10");
    assert.equal(parsed.opts.port, 45123);
    assert.equal(parsed.opts.passcode, "123456");
    assert.equal(parsed.opts.force, true);
    assert.deepEqual(parsed.opts.duids, ["DUID_A", "DUID_B"]);
  });

  it("rejects non-numeric port values", () => {
    assert.throws(
      () => parseCliArgs(["list", "--port", "not-a-number"]),
      /Invalid integer for --port/,
    );
  });
});
