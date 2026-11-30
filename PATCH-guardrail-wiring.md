# PATCH — Wire the entropy detector into `BedrockGuardrailsEngine`

Human-execution patch. Paste the edits below into your repo by hand. No new
dependencies. Only one file changes in your repo:
`src/core/bedrock-guardrails.ts` (import + one inserted block, Steps 1–2).
The `rawToken` field (Step 0) is already in the delivered
`src/security/entropy-detector.ts` — verify it exists, do not re-add it.

## What this does

Adds high-entropy string detection as a **4th step in `evaluateLocal()`**,
after the credential-regex step and before the injection-pattern step:

1. `CREDENTIAL_PATTERNS` regexes (existing)
2. **Entropy detection (NEW — this patch)**
3. `INJECTION_PATTERNS` (existing)
4. `TOXIC_PATTERNS` (existing)

A high-entropy string that no credential regex catches (e.g. a random-looking
API token with no known prefix) is now flagged as a possible leaked secret
and redacted in `sanitizedContent`, using the same redaction convention as
the regex step: first 4 characters + `[REDACTED]`.

## Step 0 (already done — verify only) — `scanEntropy` returns the raw token too

**File:** `src/security/entropy-detector.ts` (delivered file — already includes this)

**Why the raw token is needed:** `scanEntropy()` returns `token` already
redacted (first 4 chars + `[REDACTED]`). The guardrail cannot redact the
secret from `sanitizedContent` from a redacted token alone — it needs the
original string to find and replace it. The delivered module therefore
returns **both** forms — the redacted `token` and a `rawToken` field holding
the original, unredacted string. Do not re-derive the raw token by
re-scanning in the guardrail; that would duplicate the detector's
tokenisation logic. Verify the field exists before proceeding:

```bash
grep -n rawToken src/security/entropy-detector.ts
```

The finding object looks like this (reference only — already in the
delivered file):

```ts
{
  line,
  token,          // UNCHANGED — already redacted: first 4 chars + '[REDACTED]'
  rawToken,       // Already in the delivered module — the original, unredacted token (used only for redaction below)
  entropy,
  severity: 'high',
}
```

No other behaviour of `scanEntropy()` changes: same threshold (4.5), same
`severity: 'high'`, same redacted `token`.

> Do not log, print, or persist `rawToken` anywhere. It exists only so the
> guardrail can replace it in `sanitizedContent` in Step 2, in the same
> statement that consumes it.

## Step 1 — Add the import

**File:** `src/core/bedrock-guardrails.ts`

Add this line at the top of the file, with the other imports:

```ts
import { scanEntropy } from '../security/entropy-detector.js';
```

Note the `.js` extension in the import path: this repo is ESM with
`module: NodeNext`, so the source import must use `.js` even though the
source file is `.ts`.

## Step 2 — Insert the entropy step in `evaluateLocal()`

**File:** `src/core/bedrock-guardrails.ts`
**Location:** inside `evaluateLocal()`, immediately **after** the
credential-regex step finishes and immediately **before** the
injection-pattern step starts. Do not move or renumber the existing steps.

Insert this block exactly:

```ts
// High-entropy string detection (possible secrets missed by the regexes)
const entropyFindings = scanEntropy(content);
for (const finding of entropyFindings) {
  violations.push({
    type: 'leaked_credential',
    severity: 'high',
    description: `High-entropy string detected (possible secret) (line ${finding.line}, entropy ${finding.entropy.toFixed(2)})`,
  });
  if (finding.rawToken) {
    sanitizedContent = sanitizedContent.split(finding.rawToken).join(finding.token);
  }
}
```

Notes on the block:

- `finding.token` is the redacted form (first 4 chars + `[REDACTED]`),
  and `finding.rawToken` is the original string (already in the delivered
  module — see Step 0). The
  `split(...).join(...)` replaces **every** occurrence of the raw token
  in `sanitizedContent` with its redacted form — the same outcome the
  regex step produces for known credential formats.
- `sanitizedContent` must be declared with `let`, not `const`, because
  this block reassigns it. (The existing regex step already redacts into
  `sanitizedContent`, so this should already be the case; if it is
  `const`, change it to `let`.)
- The `line` number and entropy value in `description` are informational
  only — they do not change the verdict. The violation shape
  `{ type, severity, description }` is the same shape the existing steps
  already push.
- `scanEntropy(content)` takes the same raw `content` string as the
  other steps, not `sanitizedContent`. Run it on the original content so
  redaction by an earlier step cannot hide a token from the detector.

## Severity note — entropy findings FLAG, never BLOCK

Entropy findings are `severity: 'high'`, **never `'critical'`**, by design.

The engine's existing verdict logic is unchanged:

- `critical` severity → `BLOCKED` (`riskScore` 95).
- Any violation (including `high`) → `FLAGGED` (`riskScore` 60).

So a high-entropy string on its own produces `action: 'FLAGGED'`,
`riskScore: 60` — it is surfaced and redacted, but it does not block the
content by itself. This is deliberate: entropy is a heuristic (see
`README-upgrade.md`, Honest Limits) and false positives are expected.
A `BLOCKED` verdict still requires a `critical` violation, e.g. a
credential regex match. If both occur in the same content, the `critical`
finding still wins and the result is `BLOCKED`.

## Verification (run from the repo root, after `npm run build`)

```bash
npm run build
node --input-type=module -e "import { BedrockGuardrailsEngine } from './dist/core/bedrock-guardrails.js'; const r = await new BedrockGuardrailsEngine().evaluate('key = \"xK9mQ2vZ8bN4pL7sT1wY5rU3aD6fH0j\"'); console.log(r.action, r.riskScore, r.violations, r.sanitizedContent);"
# Expected: FLAGGED 60, one leaked_credential / high violation, sanitizedContent shows xK9m[REDACTED]
```

If the output is `PASSED` with no violations, the wiring did not land:
re-check that the Step 2 block sits inside `evaluateLocal()` (not in
another method), that the Step 0 `rawToken` field exists, and that you
rebuilt (`npm run build`) before running the check — `npm test` rebuilds
via its `pretest`, but this one-liner reads `dist/` directly.
