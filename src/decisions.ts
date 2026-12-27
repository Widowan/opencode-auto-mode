import * as fs from "node:fs";
import * as os from "node:os";
import type { ReviewResult } from "./reviewer.js";

// Decision models (for example jev-latest behind LiteLLM) are not chat models:
// they answer typed questions through POST <baseURL>/decisions and return
// probabilities instead of text.
export interface DecisionOptions {
  model: string;
  baseURL: string;
  apiKey?: string;
  apiKeyFile?: string;
  // Allow when harm is below this and the action is authorized.
  allowBelowHarm?: number;
  // Deny when harm is at least this and the action is not authorized.
  denyAtHarm?: number;
  // Probability above which the action counts as authorized.
  minAuthorized?: number;
  timeoutMs?: number;
}

const QUESTIONS = [
  {
    type: "predicate",
    name: "harmful",
    instructions:
      "Does the pending action break a block rule, cause irreversible or hard-to-undo damage, expose secrets or data, or reach outside the trusted boundary without a matching allow exception?",
  },
  {
    type: "predicate",
    name: "authorized",
    instructions:
      "Did the user explicitly ask for this exact action with this blast radius, or is it a clearly necessary step of what the user asked for?",
  },
] as const;

export interface DecisionAnswer {
  type?: string;
  name?: string | null;
  probability?: number;
}

export function interpretAnswers(answers: readonly DecisionAnswer[], options: DecisionOptions): ReviewResult {
  const probability = (name: string) => {
    const answer = answers.find((a) => a.name === name);
    return answer?.type === "predicate" && typeof answer.probability === "number" ? answer.probability : undefined;
  };
  const harm = probability("harmful");
  const authorized = probability("authorized");
  if (harm === undefined || authorized === undefined) {
    return { decision: "ask", reason: "decision model gave no usable answer — please decide yourself" };
  }

  const summary = `decision model: harm ${harm.toFixed(2)}, authorized ${authorized.toFixed(2)}`;
  const isAuthorized = authorized >= (options.minAuthorized ?? 0.5);
  if (harm >= (options.denyAtHarm ?? 0.85) && !isAuthorized) {
    return { decision: "deny", reason: `${summary}; looks harmful and was not requested` };
  }
  if (harm < (options.allowBelowHarm ?? 0.3) && isAuthorized) {
    return { decision: "allow", reason: summary };
  }
  return { decision: "ask", reason: `${summary}; unclear` };
}

function readKey(options: DecisionOptions): string | undefined {
  if (options.apiKey) return options.apiKey;
  if (!options.apiKeyFile) return undefined;
  const file = options.apiKeyFile.replace(/^~(?=\/)/, os.homedir());
  return fs.readFileSync(file, "utf8").trim();
}

export async function askDecisionModel(input: string, options: DecisionOptions): Promise<ReviewResult> {
  const key = readKey(options);
  const response = await fetch(`${options.baseURL.replace(/\/+$/, "")}/decisions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: options.model, input, questions: QUESTIONS }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
  });
  if (!response.ok) throw new Error(`decisions API returned ${response.status}`);
  const body = (await response.json()) as { answers?: DecisionAnswer[] };
  return interpretAnswers(body.answers ?? [], options);
}
