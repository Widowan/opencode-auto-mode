import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { SESSION_ALLOW_FILE, allowSession, isSessionAllowed } from "./sessionAllow.js";

const parents: Record<string, string | undefined> = { child: "parent", parent: undefined, other: undefined };
const parentOf = async (id: string) => parents[id];

describe("isSessionAllowed", () => {
  it("allows the session and its descendants only", async () => {
    const backup = fs.existsSync(SESSION_ALLOW_FILE) ? fs.readFileSync(SESSION_ALLOW_FILE, "utf8") : undefined;
    try {
      fs.rmSync(SESSION_ALLOW_FILE, { force: true });
      assert.equal(await isSessionAllowed("parent", parentOf), false);
      allowSession("parent");
      assert.equal(await isSessionAllowed("parent", parentOf), true);
      assert.equal(await isSessionAllowed("child", parentOf), true);
      assert.equal(await isSessionAllowed("other", parentOf), false);
    } finally {
      if (backup === undefined) fs.rmSync(SESSION_ALLOW_FILE, { force: true });
      else fs.writeFileSync(SESSION_ALLOW_FILE, backup);
    }
  });
});
