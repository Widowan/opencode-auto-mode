import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { heartbeatFile, removeHeartbeat, someTuiShows, writeHeartbeat } from "./hold.js";

const noParent = async () => undefined;

describe("heartbeat", () => {
  it("names TUI files by pid and GUI files by sanitized client ID", () => {
    assert.equal(path.basename(heartbeatFile()), `tui-${process.pid}.json`);
    assert.equal(path.basename(heartbeatFile("a/b c")), "tui-gui-a_b_c.json");
  });

  it("counts a GUI client heartbeat as a live session", async () => {
    const client = `test-${process.pid}`;
    const session = `ses_${client}`;
    try {
      assert.equal(await someTuiShows(session, noParent), false);
      writeHeartbeat([session], client);
      assert.equal(await someTuiShows(session, noParent), true);
    } finally {
      removeHeartbeat(client);
    }
  });
});
