import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addAlways, isAlwaysAllowed, wildcardMatch } from "./approvals.js";

describe("wildcardMatch", () => {
  it("star matches across slashes", () => {
    assert.equal(wildcardMatch("/tmp/foo/*", "/tmp/foo/a/b"), true);
    assert.equal(wildcardMatch("/tmp/foo/*", "/tmp/bar/a"), false);
  });
  it("question mark matches one character", () => {
    assert.equal(wildcardMatch("a?c", "abc"), true);
    assert.equal(wildcardMatch("a?c", "abbc"), false);
  });
  it("trailing ' *' also matches the bare command", () => {
    assert.equal(wildcardMatch("git status *", "git status"), true);
    assert.equal(wildcardMatch("git status *", "git status --short"), true);
    assert.equal(wildcardMatch("git status *", "git push"), false);
  });
  it("regex characters are literal", () => {
    assert.equal(wildcardMatch("a.b", "axb"), false);
    assert.equal(wildcardMatch("a.b", "a.b"), true);
  });
});

describe("isAlwaysAllowed", () => {
  it("matches only the same project and action", () => {
    addAlways("/proj", "external_directory", ["/data/*"]);
    assert.equal(isAlwaysAllowed("/proj", "external_directory", ["/data/x"]), true);
    assert.equal(isAlwaysAllowed("/other", "external_directory", ["/data/x"]), false);
    assert.equal(isAlwaysAllowed("/proj", "shell", ["/data/x"]), false);
  });
  it("every resource must match", () => {
    addAlways("/proj2", "edit", ["/a/*"]);
    assert.equal(isAlwaysAllowed("/proj2", "edit", ["/a/1", "/b/2"]), false);
    assert.equal(isAlwaysAllowed("/proj2", "edit", []), false);
  });
});
