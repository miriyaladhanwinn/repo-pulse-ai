# Bee + Alexa setup for RepoPulse AI

How to take the two new modules in `src/amazon/` live:

- `alexa-skill-handler.ts` — a real Alexa skill using the raw Alexa Skills
  Kit JSON protocol (no SDK). It is wired by injecting the six RepoPulse
  MCP tools as callbacks; it imports nothing from the repo.
- `bee-client.ts` — a `fetch`-based client for the Bee developer API
  (bee.computer), plus a pure `summariseForReview()` helper that pulls
  repo/file/symbol mentions out of a spoken transcript.

No new runtime dependencies are needed anywhere: both files use only Node
built-ins and the global `fetch` (Node 20).

## What you need (accounts & keys)

| # | Thing | Where to get it |
|---|-------|-----------------|
| 1 | Amazon developer account | https://developer.amazon.com (sign in with your Amazon account, free) |
| 2 | Alexa skill ID (`amzn1.ask.skill.…`) | Created in the Alexa developer console — see Part A |
| 3 | AWS account + a Lambda function | https://console.aws.amazon.com/lambda — see Part A |
| 4 | GitHub OAuth app (client ID + secret) | GitHub → Settings → Developer settings → OAuth Apps — see Part A, step 4 |
| 5 | Bee account + Bee app + (ideally) a Bee wearable | https://bee.computer — see Part B |
| 6 | Bee API access | Developer Mode + Bee CLI login — see Part B. **There is no API-key dashboard; see the token caveat in Part B, step 4.** |

Environment variables the code reads (never hardcode these):

| Variable | Used by | Value |
|----------|---------|-------|
| `ALEXA_SKILL_ID` | Alexa handler | Your skill ID, `amzn1.ask.skill.…` |
| `BEE_API_KEY` | Bee client | Bee Bearer token (see Part B caveat) |
| `BEE_API_BASE_URL` | Bee client | Optional. Default is the documented public endpoint `https://api.developer.bee.amazon.dev`. Set to `http://127.0.0.1:8787` to use a local `bee proxy` instead. |

---

## Part A — Alexa skill (voice: "Alexa, open Repo Pulse")

### 1. Create the skill

1. Go to https://developer.amazon.com/alexa/console/ask and click
   **Create Skill**.
2. Skill name: `RepoPulse`. Choose **Custom** model, hosting **Provision
   your own** (you will point it at your own Lambda function in step 5).
3. Invocation name: `repo pulse` (what the user says: "Alexa, open repo
   pulse").

### 2. Add the interaction model (intents + slots)

In the console go to **Build → Interaction Model → JSON Editor** and paste
this model. It declares the four custom intents the handler implements,
plus the built-ins (`AMAZON.HelpIntent`, `AMAZON.CancelIntent`,
`AMAZON.StopIntent`, `AMAZON.FallbackIntent`):

```json
{
  "interactionModel": {
    "languageModel": {
      "invocationName": "repo pulse",
      "intents": [
        {
          "name": "ReviewRepoIntent",
          "slots": [
            { "name": "Repo", "type": "AMAZON.SearchQuery" },
            { "name": "PullRequest", "type": "AMAZON.NUMBER" }
          ],
          "samples": [
            "review pull request {PullRequest} in {Repo}",
            "review {Repo}",
            "review pull request {PullRequest} for {Repo}"
          ]
        },
        {
          "name": "TriageIssueIntent",
          "slots": [
            { "name": "Repo", "type": "AMAZON.SearchQuery" },
            { "name": "IssueNumber", "type": "AMAZON.NUMBER" },
            { "name": "Issue", "type": "AMAZON.SearchQuery" }
          ],
          "samples": [
            "triage issue {IssueNumber} in {Repo}",
            "triage {Issue} in {Repo}",
            "triage issue {IssueNumber} for {Repo}"
          ]
        },
        {
          "name": "AuditIacIntent",
          "slots": [
            { "name": "Repo", "type": "AMAZON.SearchQuery" },
            { "name": "Path", "type": "AMAZON.SearchQuery" }
          ],
          "samples": [
            "audit infrastructure in {Repo}",
            "audit {Path} in {Repo}",
            "check my infrastructure as code in {Repo}"
          ]
        },
        {
          "name": "CostEstimateIntent",
          "slots": [
            { "name": "Repo", "type": "AMAZON.SearchQuery" }
          ],
          "samples": [
            "estimate the cost change for {Repo}",
            "how much will {Repo} cost",
            "estimate A W S costs for {Repo}"
          ]
        },
        { "name": "AMAZON.HelpIntent", "samples": [] },
        { "name": "AMAZON.CancelIntent", "samples": [] },
        { "name": "AMAZON.StopIntent", "samples": [] },
        { "name": "AMAZON.FallbackIntent", "samples": [] }
      ],
      "types": []
    }
  }
}
```

Then click **Save Model** and **Build Model**. (The `AMAZON.SearchQuery`
slot type is Alexa's catch-all for free-form phrases such as repo names;
that is its documented purpose.)

### 3. Copy the skill ID

On the skill list page, click **Copy Skill ID** next to RepoPulse. It
looks like `amzn1.ask.skill.…`. This is the value for `ALEXA_SKILL_ID`.

### 4. Account linking (per-user GitHub access) — REQUIRED for tool calls

The handler refuses tool intents until the user has linked their GitHub
account, and returns a `LinkAccount` card telling them to link in the
Alexa app. Linking is standard OAuth 2.0 authorization code grant
(Amazon recommends authorization code grant over implicit grant, because
implicit-grant tokens cannot expire/refresh cleanly).

1. Create a GitHub OAuth app: GitHub → Settings → Developer settings →
   **OAuth Apps** → **New OAuth App**. Note the **Client ID** and generate
   a **Client Secret**. Homepage URL can be your repo URL.
2. In the Alexa console go to **Build → Account Linking** and enable it:
   - Grant type: **Auth Code Grant**.
   - Authorization URI: `https://github.com/login/oauth/authorize`
   - Access Token URI: `https://github.com/login/oauth/access_token`
   - Client ID / Client Secret: from the GitHub OAuth app above.
   - Scope: `repo` (lets the skill read private repos and issues; use
     `repo` only if the tools need private-repo access, otherwise a
     narrower scope is enough).
   - The console will show you Alexa's **Redirect URLs** — copy them into
     the GitHub OAuth app's **Authorization callback URL** field (GitHub
     OAuth apps accept a single callback URL; if Alexa shows several,
     use the one for your skill's region).
3. These two GitHub endpoints are from the official GitHub docs
   ("Authorizing OAuth apps",
   https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps):
   `GET https://github.com/login/oauth/authorize` and
   `POST https://github.com/login/oauth/access_token`.

Once linked, Alexa sends the user's GitHub access token in every request
as `session.user.accessToken`; the handler forwards it to the injected
tools as `accessToken` in the tool input. The token is never logged or
spoken.

### 5. Deploy the Lambda function

1. In the AWS Lambda console create a function: runtime **Node.js 20.x**,
   architecture x86_64.
2. Package the repo's built output (which must include
   `src/amazon/alexa-skill-handler.ts` compiled, plus the repo's tool
   implementations) as a `.zip` and upload it, or deploy with your usual
   pipeline. The Lambda handler export must be a function taking the Alexa
   request event and returning the Alexa response — see the wiring snippet
   in step 6.
3. In the Lambda console, **Configuration → Environment variables**, set:
   - `ALEXA_SKILL_ID` = the skill ID from step 3.
   - `BEE_API_KEY` / `BEE_API_BASE_URL` if the Lambda also uses the Bee
     client (see Part B).
4. Add the Alexa trigger: **Configuration → Triggers → Add trigger →
   Alexa Skills Kit**, and enter/paste the skill ID when asked. This is
   what lets Alexa invoke the function; the handler additionally checks
   the `applicationId` on every request itself.

### 6. Wire the tools in (one-time code step, done in the repo)

The handler takes the tools as injected callbacks, so the repo's server
entry point (`amazonEntry`) wires them in. Conceptually:

```ts
import { createAlexaHandler } from "./amazon/alexa-skill-handler.js";

// `tools` are the repo's existing MCP tool implementations —
// review_pull_request_diff, aws_audit_iac, estimate_aws_cost_delta,
// apply_bedrock_guardrail, triage_github_issue, slice_diff_hunks —
// each an async function taking one JSON-shaped input object.
export const handler = createAlexaHandler(tools, {
  skillId: process.env.ALEXA_SKILL_ID,
});
```

Exact import paths for the repo's tool implementations are deliberately
not written here — wire them from `amazonEntry` where they already live.
`apply_bedrock_guardrail` and `slice_diff_hunks` are accepted by the
`Tools` interface but no voice intent calls them yet; add intents for
them later if needed.

### 7. Test

1. In the Alexa console go to **Test**, enable testing for **Development**,
   and type or speak: "open repo pulse", then "review pull request 12 in
   RepoPulse".
2. Before linking, the skill should answer with the link-account prompt.
   After linking (Alexa app → RepoPulse skill → Link Account → sign in
   with GitHub), the same request should run the real tool and speak the
   result.
3. You can also invoke the Lambda directly from its console with a test
   event shaped like an Alexa `LaunchRequest` (see the official Request
   and Response JSON Reference linked at the top of
   `alexa-skill-handler.ts`).

---

## Part B — Bee API (spoken notes → review context)

### 1. What the Bee API is

Bee (bee.computer, the wearable that captures your conversations) has a
**publicly documented developer API** — this was verified, not assumed:

- Docs: https://docs.bee.computer/docs/api
- Public endpoint: `https://api.developer.bee.amazon.dev`, all paths under
  `/v1/*`, auth `Authorization: Bearer <token>`.
- Verified endpoints used by `bee-client.ts`: `GET /v1/me`,
  `GET /v1/conversations`, `GET /v1/conversations/:id`,
  `POST /v1/search/conversations` (BM25) and
  `POST /v1/search/conversations/neural`, `GET /v1/daily`,
  `GET /v1/todos`, `GET /v1/facts`, `GET /v1/changes`, `GET /v1/stream`.
- `/v1/threads` (chat with the Bee agent) is **preview, test users only**
  — it answers `403 {"error": "test_user_required"}` for everyone else,
  so the client does not implement it.
- There is **no upload/transcribe endpoint**: Bee transcribes on the
  wearable; the API serves transcripts back. `fetchRecentTranscriptText()`
  is the transcribe-style read.
- The old pre-acquisition API (`api.bee.computer` with `x-api-key`) was
  retired after the Amazon acquisition — do not use it.

### 2. Enable Developer Mode and install the CLI

1. Install the latest **Bee iOS app** and make sure you have a Bee
   account (and, for live transcripts, a paired Bee wearable).
2. In the Bee app open **Settings** and tap the **Version** row **5 times**
   until Developer Mode unlocks.
   (Docs: https://docs.bee.computer/docs/developer-mode)
3. Install the CLI:
   ```bash
   npm install -g @beeai/cli
   ```

### 3. Log in and verify

```bash
bee login     # opens a browser flow; the CLI stores the credential
bee status    # should show you as authenticated
bee ping      # server reachability check
bee me --json # your Bee profile, proves data access works
```

### 4. Token caveat — read this before deploying to Lambda ⚠️

The official docs show API calls as
`curl -H "Authorization: Bearer $BEE_TOKEN" https://api.developer.bee.amazon.dev/v1/me`,
but they **do not document where a long-lived token value can be copied
from** — there is no API-key dashboard page in the public docs, and the
CLI manages the credential itself after `bee login`. How to export that
token into a server env var (`BEE_API_KEY` on Lambda) is therefore
**unverified**. Do not guess at a token-export command.

What is verified and works today:

- **Local use — `bee proxy` (recommended).** The CLI serves the same
  `/v1/*` API on loopback and handles auth for you:
  ```bash
  bee proxy            # serves http://127.0.0.1:8787 (default port)
  ```
  Point the client at it with `BEE_API_BASE_URL=http://127.0.0.1:8787`
  and no `BEE_API_KEY` is needed — the client detects a localhost base
  URL and sends no `Authorization` header. Never expose the proxy to the
  internet: it provides unauthenticated access to your Bee data.
- **Direct cloud calls** need a `BEE_API_KEY` value. The client is ready
  for one (`BEE_API_KEY` env var, Bearer header, default base URL
  `https://api.developer.bee.amazon.dev`), but **live Lambda use is
  blocked until a documented way to obtain the token value is confirmed**.
  Next step: check `bee login --help` / `bee --help` on a machine with
  the CLI installed for a token-export option, or ask Bee support — and
  only then put the value in Lambda env vars (never in code).

### 5. How the Bee client is meant to be used

```ts
import { BeeClient, summariseForReview } from "./amazon/bee-client.js";

// Local dev (bee proxy running): no key needed.
const bee = new BeeClient({ baseUrl: "http://127.0.0.1:8787" });

// …or cloud: new BeeClient() reads BEE_API_KEY / BEE_API_BASE_URL.
const transcript = await bee.fetchRecentTranscriptText({
  query: "RepoPulse review", // optional keyword filter
  limit: 5,
});

const mentions = summariseForReview(transcript, [
  "RepoPulse",
  "src/amazon/alexa-skill-handler.ts",
  "createAlexaHandler",
  "server.ts",
]);
// mentions.mentionedSymbols    -> symbols actually spoken about
// mentions.relevantSentences   -> the sentences that mention them
// Feed those into review_pull_request_diff as extra review context.
```

`extractTranscriptText()` and `summariseForReview()` are pure functions
with no network access, so they are unit-testable without Bee credentials.

---

## What I could not verify

- **Bee token export.** The public docs do not say how to get a
  long-lived `BEE_TOKEN` value out of the CLI login flow. Local `bee
  proxy` use is fully documented; Lambda use is blocked on this one
  fact. (See Part B, step 4.)
- **Bee response JSON schemas.** The API reference lists endpoints but
  does not publish response schemas for conversations/dailies. The
  client parses defensively (bare array or `{conversations: […]}` /
  `{results: […]}` envelopes; utterances via `utterances[].text`, falling
  back to `transcript` / `text` / `summary`). If a field name differs in
  practice, transcript extraction degrades to empty rather than crashing
  — check a real `GET /v1/conversations/:id` response once and tighten
  the types if needed.
- **Alexa skill certification.** These steps cover a development skill
  (Test tab + your own devices). Publishing the skill publicly needs
  Amazon's certification review (privacy policy URL, etc.) — not covered
  here.
- **GitHub OAuth callback URL.** Alexa shows its redirect URLs in the
  console when you configure account linking; GitHub OAuth apps accept
  exactly one callback URL, so copy the one matching your skill's region
  from the console rather than guessing.
- **Lambda packaging details.** The exact zip/deploy command depends on
  the repo's existing build (TypeScript 5.7, Node 20 ESM, NodeNext).
  The handler itself is dependency-free; it just needs to be in the
  deployed bundle alongside the compiled tool implementations.

## Sources (all read 2026-11-28)

- Alexa — Request and Response JSON Reference:
  https://developer.amazon.com/en-US/docs/alexa/custom-skills/request-and-response-json-reference.html
- Alexa — Request Types Reference:
  https://developer.amazon.com/en-US/docs/alexa/custom-skills/request-types-reference.html
- Alexa — Account Linking for Custom Skills:
  https://www.developer.amazon.com/ja/docs/alexaplus/account-linking/account-linking-for-custom-skills.html
- Alexa — Host a Custom Skill as an AWS Lambda Function:
  https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-an-aws-lambda-function.html
- Bee — API reference: https://docs.bee.computer/docs/api
- Bee — Getting Started: https://docs.bee.computer/docs
- Bee — Developer Mode: https://docs.bee.computer/docs/developer-mode
- Bee CLI: https://github.com/bee-computer/bee-cli
- GitHub — Authorizing OAuth apps:
  https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
