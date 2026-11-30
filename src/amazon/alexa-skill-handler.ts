/**
 * RepoPulse AI — Alexa skill handler (raw Alexa Skills Kit JSON protocol).
 *
 * No SDK is imported. Alexa talks to a skill as plain JSON over HTTPS / via
 * AWS Lambda: the skill receives a request object (`version`, `session`,
 * `context`, `request`) and returns a response object (`version`,
 * `sessionAttributes`, `response` with `outputSpeech`, `card`, `reprompt`,
 * `shouldEndSession`). This file implements that protocol directly.
 *
 * Verified against the official Alexa Skills Kit docs (read 2026-11-28):
 * - Request and Response JSON Reference
 *   https://developer.amazon.com/en-US/docs/alexa/custom-skills/request-and-response-json-reference.html
 * - Request Types Reference (LaunchRequest, IntentRequest, SessionEndedRequest)
 *   https://developer.amazon.com/en-US/docs/alexa/custom-skills/request-types-reference.html
 * - Account Linking for Custom Skills (OAuth 2.0; access token arrives as
 *   `session.user.accessToken` / `context.System.user.accessToken`; a
 *   `LinkAccount` card sends the user to link their account)
 *   https://www.developer.amazon.com/ja/docs/alexaplus/account-linking/account-linking-for-custom-skills.html
 * - Host a Custom Skill as an AWS Lambda Function
 *   https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-an-aws-lambda-function.html
 *
 * WIRING — this file imports NOTHING from the RepoPulse repo. The six MCP
 * tools are injected as callbacks through the `Tools` interface, so the
 * caller (the repo's `amazonEntry` server entry point) wires the real tool
 * implementations in. `apply_bedrock_guardrail` and `slice_diff_hunks` are
 * part of the interface for future intents; no voice intent calls them yet.
 *
 * SECURITY
 * - When a skill ID is configured (constructor option `skillId`, or the
 *   `ALEXA_SKILL_ID` env var), every request's `applicationId` (from
 *   `session.application.applicationId`, falling back to
 *   `context.System.application.applicationId`) is checked against it and
 *   mismatched requests are refused with a spoken error. This is the
 *   application-ID check the ASK docs describe for verifying a request was
 *   intended for this skill. Full request-signature verification (certificate
 *   chain + timestamp) applies to skills hosted as a public web service; a
 *   Lambda function invoked through the Alexa Skills Kit trigger does not
 *   need it, because Alexa invokes the function directly.
 * - Per-user GitHub access comes from Alexa account linking (OAuth 2.0
 *   authorization code grant — see BEE-ALEXA-SETUP.md). The linked GitHub
 *   access token arrives in the request as `accessToken`; the handler passes
 *   it through to the injected tools as `accessToken` in the tool input so
 *   the tools can call GitHub on that user's behalf. The token is never
 *   logged and never spoken.
 * - No secrets are hardcoded. The only configuration is env / options.
 *
 * RESPONSE LIMITS (from the official reference): `outputSpeech` max 8,000
 * characters, card text max 8,000 characters, total response max 120 KB.
 * Tool output is converted to plain spoken sentences and truncated well
 * inside those limits.
 */

/** JSON-shaped data, the only thing tools accept and return. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** A single tool call: one JSON-shaped input object in, unknown data out. */
export type ToolFn = (input: Record<string, JsonValue>) => Promise<unknown>;

/**
 * The six RepoPulse MCP tools, injected by the caller. The handler only
 * calls the four wired to voice intents; the other two are accepted so the
 * same `Tools` object can be shared with the rest of the server.
 */
export interface Tools {
  review_pull_request_diff: ToolFn;
  aws_audit_iac: ToolFn;
  estimate_aws_cost_delta: ToolFn;
  apply_bedrock_guardrail: ToolFn;
  triage_github_issue: ToolFn;
  slice_diff_hunks: ToolFn;
}

export interface AlexaHandlerOptions {
  /**
   * Expected Alexa skill ID (`amzn1.ask.skill.…`). Falls back to the
   * `ALEXA_SKILL_ID` env var. When neither is set, the application-ID
   * check is skipped — set one before going live.
   */
  skillId?: string;
}

/** The Lambda-style handler: one Alexa request event in, one response out. */
export type AlexaHandler = (event: unknown) => Promise<AlexaResponse>;

/** Response shape, per the official Request and Response JSON Reference. */
export interface AlexaResponse {
  version: "1.0";
  sessionAttributes?: Record<string, JsonValue>;
  response: {
    outputSpeech?: { type: "PlainText"; text: string };
    card?:
      | { type: "Simple"; title: string; content: string }
      | { type: "LinkAccount" };
    reprompt?: { outputSpeech: { type: "PlainText"; text: string } };
    shouldEndSession?: boolean;
  };
}

// ---------------------------------------------------------------------------
// Small unknown-safe helpers (strict mode: no `any` anywhere in this file).
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Read a nested string: `getString(event, "session", "application", "applicationId")`. */
function getString(root: unknown, ...path: string[]): string | undefined {
  let current: unknown = root;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return asString(current);
}

/** The Alexa skill (application) ID for this request, from session or context. */
function requestApplicationId(event: unknown): string | undefined {
  return (
    getString(event, "session", "application", "applicationId") ??
    getString(event, "context", "System", "application", "applicationId")
  );
}

/** The linked-account access token for this user, if account linking is done. */
function requestAccessToken(event: unknown): string | undefined {
  return (
    getString(event, "session", "user", "accessToken") ??
    getString(event, "context", "System", "user", "accessToken")
  );
}

/**
 * Read an intent slot value. Prefers the entity-resolved canonical value
 * (`resolutions.resolutionsPerAuthority[0].values[0].value.name`) when Alexa
 * resolved one, otherwise the raw spoken `value`.
 */
function slotValue(intent: Record<string, unknown>, slotName: string): string | undefined {
  const slots = intent["slots"];
  if (!isRecord(slots)) return undefined;
  const slot = slots[slotName];
  if (!isRecord(slot)) return undefined;
  const resolutions = slot["resolutions"];
  if (isRecord(resolutions)) {
    const authorities = resolutions["resolutionsPerAuthority"];
    if (Array.isArray(authorities)) {
      for (const authority of authorities) {
        if (!isRecord(authority)) continue;
        const values = authority["values"];
        if (Array.isArray(values) && values.length > 0) {
          const first = values[0];
          if (isRecord(first)) {
            const resolved = first["value"];
            if (isRecord(resolved)) {
              const name = asString(resolved["name"]);
              if (name) return name;
            }
          }
        }
      }
    }
  }
  return asString(slot["value"]);
}

// ---------------------------------------------------------------------------
// Speech / response builders.
// ---------------------------------------------------------------------------

const MAX_SPEECH_CHARS = 7500; // Official limit is 8,000; stay inside it.
const MAX_CARD_CHARS = 4000;

/**
 * Turn arbitrary tool output into plain spoken sentences. Markdown is
 * stripped (Alexa speaks PlainText), whitespace is collapsed, and the
 * result is truncated inside the 8,000-character outputSpeech limit.
 */
export function toPlainSpeech(result: unknown): string {
  let text: string;
  if (typeof result === "string") {
    text = result;
  } else if (isRecord(result)) {
    const summary =
      asString(result["summary"]) ??
      asString(result["text"]) ??
      asString(result["message"]) ??
      asString(result["spoken"]) ??
      asString(result["speak"]);
    text = summary ?? JSON.stringify(result);
  } else if (Array.isArray(result)) {
    text = result.map((item) => toPlainSpeech(item)).join(" ");
  } else if (result === null || result === undefined) {
    text = "";
  } else {
    text = String(result);
  }
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // [label](url) -> label
    .replace(/[*_`#>|]/g, "") // markdown emphasis / code / headings / quotes
    .replace(/https?:\/\/\S+/g, "") // never read URLs aloud
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SPEECH_CHARS);
}

function buildResponse(
  speech: string,
  opts: {
    cardTitle?: string;
    cardContent?: string;
    reprompt?: string;
    shouldEndSession?: boolean;
    linkAccount?: boolean;
  } = {},
): AlexaResponse {
  const response: AlexaResponse["response"] = {
    outputSpeech: { type: "PlainText", text: speech },
    shouldEndSession: opts.shouldEndSession ?? false,
  };
  if (opts.linkAccount) {
    response.card = { type: "LinkAccount" };
  } else if (opts.cardTitle) {
    response.card = {
      type: "Simple",
      title: opts.cardTitle,
      content: (opts.cardContent ?? speech).slice(0, MAX_CARD_CHARS),
    };
  }
  if (opts.reprompt) {
    response.reprompt = {
      outputSpeech: { type: "PlainText", text: opts.reprompt },
    };
  }
  return { version: "1.0", response };
}

function errorResponse(speech: string): AlexaResponse {
  return buildResponse(speech, { shouldEndSession: true });
}

const WELCOME_SPEECH =
  "Welcome to Repo Pulse. I can review a pull request, triage a GitHub issue, " +
  "audit your infrastructure as code, or estimate an A W S cost change. " +
  "For example, say: review pull request 12 in my repo, or triage issue 5. " +
  "What would you like to do?";

const HELP_SPEECH =
  "You can ask me to review a pull request, triage a GitHub issue, audit " +
  "infrastructure as code, or estimate an A W S cost change. Just tell me " +
  "the repository name first. For example: review pull request 12 in " +
  "Repo Pulse. What would you like to do?";

const LINK_ACCOUNT_SPEECH =
  "To use Repo Pulse, first link your GitHub account in the Alexa app. " +
  "Open the Repo Pulse skill in the Alexa app and tap Link Account, then " +
  "sign in with GitHub. After that, ask me again.";

const MISSING_REPO_SPEECH =
  "Which repository should I use? Please say the repository name, for " +
  "example: Repo Pulse.";

// ---------------------------------------------------------------------------
// Handler factory.
// ---------------------------------------------------------------------------

export function createAlexaHandler(
  tools: Tools,
  opts: AlexaHandlerOptions = {},
): AlexaHandler {
  const expectedSkillId =
    opts.skillId ?? process.env.ALEXA_SKILL_ID ?? "";

  return async (event: unknown): Promise<AlexaResponse> => {
    if (!isRecord(event) || !isRecord(event["request"])) {
      return errorResponse(
        "Sorry, I could not understand that request. Please try again.",
      );
    }
    const request = event["request"];

    // Skill ID verification (applicationId check).
    if (expectedSkillId) {
      const applicationId = requestApplicationId(event);
      if (applicationId !== expectedSkillId) {
        return errorResponse(
          "Sorry, this request was not intended for this skill.",
        );
      }
    }

    const requestType = asString(request["type"]);

    try {
      switch (requestType) {
        case "LaunchRequest":
          return buildResponse(WELCOME_SPEECH, {
            cardTitle: "RepoPulse",
            cardContent:
              "Review pull requests, triage issues, audit infrastructure as code, and estimate AWS cost changes — by voice.",
            reprompt: "What would you like me to do?",
            shouldEndSession: false,
          });

        case "SessionEndedRequest":
          // Alexa ignores the response to SessionEndedRequest; keep it minimal.
          return { version: "1.0", response: { shouldEndSession: true } };

        case "IntentRequest": {
          const intent = request["intent"];
          if (!isRecord(intent)) {
            return errorResponse(
              "Sorry, I could not understand that request. Please try again.",
            );
          }
          return await handleIntent(intent, event, tools);
        }

        default:
          return errorResponse(
            "Sorry, I do not know how to handle that kind of request.",
          );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown error";
      // Never leak internals (tokens, stack traces) into speech.
      void detail;
      return buildResponse(
        "Sorry, something went wrong while handling that request. Please try again in a moment.",
        {
          reprompt: "Would you like to try something else?",
          shouldEndSession: false,
        },
      );
    }
  };
}

async function handleIntent(
  intent: Record<string, unknown>,
  event: unknown,
  tools: Tools,
): Promise<AlexaResponse> {
  const intentName = asString(intent["name"]) ?? "";

  switch (intentName) {
    case "AMAZON.HelpIntent":
      return buildResponse(HELP_SPEECH, {
        cardTitle: "RepoPulse — Help",
        reprompt: "What would you like me to do?",
        shouldEndSession: false,
      });

    case "AMAZON.CancelIntent":
    case "AMAZON.StopIntent":
      return buildResponse("Goodbye.", { shouldEndSession: true });

    case "AMAZON.FallbackIntent":
      return buildResponse(
        "Sorry, I did not understand that. You can ask me to review a pull request, triage an issue, audit infrastructure, or estimate a cost change.",
        {
          reprompt: "What would you like me to do?",
          shouldEndSession: false,
        },
      );

    case "ReviewRepoIntent":
    case "TriageIssueIntent":
    case "AuditIacIntent":
    case "CostEstimateIntent":
      return await handleToolIntent(intentName, intent, event, tools);

    default:
      return buildResponse(
        "Sorry, I do not know that request. You can ask me to review a pull request, triage an issue, audit infrastructure, or estimate a cost change.",
        {
          reprompt: "What would you like me to do?",
          shouldEndSession: false,
        },
      );
  }
}

/**
 * The four tool-backed intents. Each needs a repository name (slot `Repo`)
 * and a linked GitHub account. The linked access token is passed to the
 * tool as `accessToken` in its input so the tool can act as that user.
 */
async function handleToolIntent(
  intentName: string,
  intent: Record<string, unknown>,
  event: unknown,
  tools: Tools,
): Promise<AlexaResponse> {
  const accessToken = requestAccessToken(event);
  if (!accessToken) {
    return buildResponse(LINK_ACCOUNT_SPEECH, {
      linkAccount: true,
      shouldEndSession: true,
    });
  }

  const repo =
    slotValue(intent, "Repo") ?? slotValue(intent, "Repository");
  if (!repo) {
    return buildResponse(MISSING_REPO_SPEECH, {
      reprompt: "Please tell me the repository name.",
      shouldEndSession: false,
    });
  }

  // Base input every tool call carries. Extra slot values are added below.
  const input: Record<string, JsonValue> = { repo, accessToken };

  let tool: ToolFn;
  let cardTitle: string;
  let leadIn: string;

  switch (intentName) {
    case "ReviewRepoIntent": {
      const pullRequest =
        slotValue(intent, "PullRequest") ?? slotValue(intent, "PullRequestNumber");
      if (pullRequest) input["pullRequest"] = pullRequest;
      tool = tools.review_pull_request_diff;
      cardTitle = `RepoPulse — PR review: ${repo}`;
      leadIn = pullRequest
        ? `Here is the review of pull request ${pullRequest} in ${repo}. `
        : `Here is the review for ${repo}. `;
      break;
    }
    case "TriageIssueIntent": {
      const issue =
        slotValue(intent, "IssueNumber") ??
        slotValue(intent, "Issue") ??
        slotValue(intent, "IssueTitle");
      if (issue) input["issue"] = issue;
      tool = tools.triage_github_issue;
      cardTitle = `RepoPulse — Issue triage: ${repo}`;
      leadIn = `Here is the triage for ${repo}. `;
      break;
    }
    case "AuditIacIntent": {
      const path = slotValue(intent, "Path") ?? slotValue(intent, "File");
      if (path) input["path"] = path;
      tool = tools.aws_audit_iac;
      cardTitle = `RepoPulse — IaC audit: ${repo}`;
      leadIn = `Here is the infrastructure audit for ${repo}. `;
      break;
    }
    case "CostEstimateIntent": {
      tool = tools.estimate_aws_cost_delta;
      cardTitle = `RepoPulse — Cost estimate: ${repo}`;
      leadIn = `Here is the cost estimate for ${repo}. `;
      break;
    }
    default:
      return errorResponse("Sorry, I do not know that request.");
  }

  const result = await tool(input);
  const spoken = toPlainSpeech(result);
  const speech = spoken
    ? leadIn + spoken
    : leadIn +
      "The tool ran but returned no summary I can read out. Check the RepoPulse card in the Alexa app for details.";

  return buildResponse(speech, {
    cardTitle,
    cardContent: spoken || "No summary returned.",
    reprompt: "Would you like me to do anything else?",
    shouldEndSession: false,
  });
}
