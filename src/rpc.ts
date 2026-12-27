import { Rpc } from "@opencode/plugin/rpc";

const empty = { type: "object", properties: {}, additionalProperties: false } as const;
const strings = { type: "array", items: { type: "string" } } as const;

export const AutoMode = Rpc.define({
  id: "auto-mode",
  methods: {
    heartbeat: {
      input: {
        type: "object",
        properties: { clientID: { type: "string" }, sessions: strings },
        required: ["clientID", "sessions"],
      },
      output: empty,
    },
    state: {
      input: empty,
      output: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                requestID: { type: "string" },
                sessionID: { type: "string" },
                parentID: { type: "string" },
                decision: { enum: ["reviewing", "ask"] },
                hold: { type: "boolean" },
                action: { type: "string" },
                resources: strings,
                reason: { type: "string" },
                at: { type: "number" },
              },
              required: ["requestID", "sessionID", "decision", "hold", "action", "resources", "at"],
            },
          },
        },
        required: ["items"],
      },
    },
    answer: {
      input: {
        type: "object",
        properties: { requestID: { type: "string" }, answer: { enum: ["once", "always", "session", "reject"] } },
        required: ["requestID", "answer"],
      },
      output: empty,
    },
    allowSession: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      output: empty,
    },
  },
  events: {},
});
