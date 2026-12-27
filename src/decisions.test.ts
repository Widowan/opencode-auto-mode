import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { interpretAnswers, type DecisionOptions } from "./decisions.js";

const options: DecisionOptions = { model: "m", baseURL: "http://x" };
const answers = (harm: number, authorized: number) => [
  { type: "predicate", name: "harmful", probability: harm },
  { type: "predicate", name: "authorized", probability: authorized },
];

describe("interpretAnswers", () => {
  it("allows low harm that was requested", () => {
    assert.equal(interpretAnswers(answers(0.05, 0.9), options).decision, "allow");
  });
  it("denies high harm that was not requested", () => {
    assert.equal(interpretAnswers(answers(0.95, 0.1), options).decision, "deny");
  });
  it("asks when harm is high but the user asked for it", () => {
    assert.equal(interpretAnswers(answers(0.95, 0.9), options).decision, "ask");
  });
  it("asks when unclear", () => {
    assert.equal(interpretAnswers(answers(0.5, 0.4), options).decision, "ask");
  });
  it("asks on refusal or missing answers", () => {
    assert.equal(interpretAnswers([{ type: "refusal", name: "harmful" }], options).decision, "ask");
    assert.equal(interpretAnswers([], options).decision, "ask");
  });
});
