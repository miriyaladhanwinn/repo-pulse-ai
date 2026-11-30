# RepoPulse AI — Upgrade: taint tracking, OSV audit, entropy detection, Alexa + Bee

Human-execution install guide. The user copies the delivered files into the
repo, applies the guardrail patch, then builds, tests, lints, commits, and
pushes. No new runtime dependencies — only Node built-ins + global `fetch`.

Repo assumptions (do not change these): TypeScript 5.7, Node 20 ESM
(`"type": "module"`), strict mode, `target` ES2022, `module` NodeNext,
`outDir` `./dist`, `rootDir` `./src`. Tests use `node:test` +
`node:assert/strict` and test files **must** live in `src/tests/`
(`npm test` only runs `dist/tests/*.test.js`). Scripts: `build` = `tsc`;
`test` = `node --test` over `dist/tests/*.test.js` with `pretest` = `build`;
`lint` = `tsc --noEmit`.

## Install — in this order

### 1. Copy the delivered files into your repo at the SAME paths

Copy every delivered file to the identical relative path inside your repo:

- `src/security/*` → `<repo>/src/security/`
- `src/tests/*` → `<repo>/src/tests/`
- `src/amazon/*` → `<repo>/src/amazon/`

Do not rename files or flatten directories. The modules import each other
by these relative paths (e.g. the guardrail imports
`../security/entropy-detector.js`), so a different layout breaks the build.
Do not copy any other files from the delivery directory into the repo.

### 2. Apply `PATCH-guardrail-wiring.md`

Follow that file exactly, in order: Step 0 (add the `rawToken` field to
`scanEntropy()` in `src/security/entropy-detector.ts`), Step 1 (add the
`scanEntropy` import to `src/core/bedrock-guardrails.ts`), Step 2 (insert
the entropy block in `evaluateLocal()`, after the credential-regex step
and before the injection step). Then run its 3-line verification snippet —
it should print `FLAGGED 60` with one `leaked_credential` / `high`
violation and `xK9m[REDACTED]` in `sanitizedContent`.

### 3. `npm install`

```bash
npm install
```

This upgrade adds **no new dependencies**, so this step should change
nothing. Run it anyway to confirm the lockfile / `node_modules` state is
clean before building. If it proposes adding a package, stop — nothing in
this upgrade requires one.

### 4. `npm run build` — must be clean

```bash
npm run build
```

The build must complete with no TypeScript errors. Fix any error in the
source (most likely a wrong import path or a type mismatch in the new
files) before moving on — `npm test` rebuilds via `pretest`, but a failing
build means the test run that follows is testing stale output.

### 5. `npm test` — full suite

```bash
npm test
```

This runs the whole suite (`pretest` rebuilds first, then
`node --test` over `dist/tests/*.test.js`). All tests must pass, including
the pre-existing tests — a new-module failure and a regression in an old
test both block the commit.

**Record the exact pass count from the real run here — do not cite any
count that was not produced by a run:**

- Tests passing: ____ / ____ (fill in from the actual `npm test` output)
- Tests failing: ____ (must be 0 before committing)

### 6. `npm run lint`

```bash
npm run lint
```

This is `tsc --noEmit` — a second, clean typecheck with no output files.
It must also be clean. If it reports errors that `npm run build` did not,
treat them as real and fix them before committing.

### 7. Commit with a clear message

```bash
git add src/security src/amazon src/tests src/core/bedrock-guardrails.ts
git commit -m "Add taint tracking, OSV audit, entropy detection, Alexa handler and Bee client

- Taint tracker flags unsanitised user input reaching dangerous sinks
- OSV audit checks lockfile dependencies against osv.dev (no API key)
- Entropy detector flags high-entropy strings as possible secrets in the guardrail
- Raw Alexa JSON-protocol Lambda handler (tools injected, no SDK) and fetch-based Bee client"
```

Adjust the paths in `git add` if your working tree has other unrelated
changes — commit only this upgrade.

### 8. Push to `main`

```bash
git push origin main
```

**Note: push is currently blocked on GitHub 2FA recovery.** The account's
TOTP secret was only on the old phone, recovery was submitted 27 Nov 2026,
and GitHub Support replies in 1–3 business days. Do not attempt a
workaround push from another account or a fresh account — push to `main`
when access returns. Until then, the commit in Step 7 is safe locally;
nothing in Steps 1–7 needs GitHub access.

## What each module adds

**Taint tracker (`src/security/taint-tracker.ts`).** Scans file content for
user-controlled input (sources such as request data and CLI / environment
input) reaching dangerous sinks (such as command execution, SQL, and
dynamic evaluation) and reports each finding with file, line, sink, source,
severity (`high` / `medium`), CWE, and a message. Entry points:
`scanFileContent(filePath, content)` for one file and `scanTaint(content)`
for a raw string. It gives the guardrail / review flow a concrete
"untrusted data reaches a dangerous call" signal instead of relying only
on pattern-matching the secret itself.

**OSV audit (`src/security/osv-audit.ts`).** Audits the project's
dependencies against the OSV vulnerability database. `parseLockfiles(dir)`
reads the lockfiles it can parse, `queryOsv(packages, opts?)` queries
`osv.dev` over HTTPS (no API key needed), and `auditDependencies(dir, opts?)`
runs the whole flow and returns the vulnerable packages found. It answers
"is anything I depend on already known-vulnerable?" at review time, with
no credentials to configure and no new dependency to install.

**Entropy detector (`src/security/entropy-detector.ts`).** A pure module
(no I/O, no dependencies) that scores how random-looking a string is.
`shannonEntropy(token)` returns the Shannon entropy of one token, and
`scanEntropy(content, filePath?)` scans content for high-entropy tokens
and returns each finding with line, token (already redacted to first 4
chars + `[REDACTED]`), entropy, and `severity: 'high'`. Wired into
`BedrockGuardrailsEngine.evaluateLocal()` by `PATCH-guardrail-wiring.md`,
it catches random-looking secrets that have no known prefix for the
credential regexes to match.

**Alexa skill handler (`src/amazon/alexa-skill-handler.ts`).** A raw Alexa
JSON-protocol Lambda handler — it speaks the Alexa request/response JSON
directly, with no Alexa SDK import. RepoPulse AI tools are injected into
the handler (rather than imported as a hard dependency), so the same
handler can be wired to different tool sets. It is the real handler code
for an Alexa skill front-end to RepoPulse AI, not a mock or a stub.

**Bee client (`src/amazon/bee-client.ts`).** A `fetch`-based client for
Bee, with auth configured from environment variables. It lets RepoPulse AI
talk to Bee over plain HTTPS with no SDK and no new dependency. Like the
Alexa handler, the code is real and complete — going live is a matter of
accounts and keys (see Honest Limits), not of finishing the client.

## Honest limits

- **Taint tracker is regex / line-based, not a full data-flow engine.**
  It matches sources and sinks by pattern on each line. There is no AST,
  no inter-procedural tracking, and no alias analysis — so it can miss
  taint that flows through a helper function, a variable reassignment, or
  another file, and it can flag a sink that is in fact safe. Treat its
  findings as leads to review, not as proven vulnerabilities.
- **OSV audit only covers the npm / PyPI / Go lockfiles it can parse.**
  A lockfile format it cannot parse, a dependency listed only in a
  manifest with no lockfile, or a private / unlisted package simply is
  not checked. A clean OSV result means "nothing known-vulnerable among
  the lockfiles parsed", not "all dependencies are safe". It also needs
  network access to `osv.dev` at audit time.
- **Entropy is a heuristic — expect false positives. Threshold 4.5.**
  Any sufficiently random-looking string scores high: hashes, encoded
  blobs, UUIDs, and long random IDs in test fixtures or sample data will
  be flagged even though they are not secrets. That is why entropy
  findings are `severity: 'high'` and only ever `FLAGGED`, never
  `BLOCKED` on their own (see the patch). If a legitimate high-entropy
  value is flagged repeatedly, allowlist it at the call site rather than
  raising the threshold globally.
- **Alexa / Bee need your Amazon developer + Bee accounts and keys to go
  live. The code is real; live use is not yet possible.** The Alexa
  handler needs a registered Alexa skill (and its Lambda wiring) and the
  Bee client needs Bee credentials in the environment. Until those exist,
  both modules are built, tested, and shippable code that has not yet
  talked to a live Alexa or Bee account. Do not present either as a live
  integration in a CFP, README, or demo until the accounts and keys are
  in place and a live call has succeeded.
- **No PII detector is included.** This upgrade adds secret / taint /
  vulnerability detection only. Names, addresses, phone numbers, and
  other personal data are not detected, redacted, or blocked by any
  module in this delivery.
