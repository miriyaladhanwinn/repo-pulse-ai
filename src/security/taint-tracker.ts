/**
 * taint-tracker.ts — static taint-tracking SAST for TypeScript / JavaScript.
 *
 * HONEST LIMITS — read this before relying on the results:
 * This is a regex / line-based heuristic, NOT a full data-flow engine.
 * It has no AST, no inter-procedural tracking, no control-flow analysis,
 * and no sanitizer recognition beyond a small allowlist of known-safe
 * wrappers (encodeURIComponent / encodeURI / escape, and numeric
 * conversions such as Number / parseInt / parseFloat). It tracks taint
 * within a single file, one line at a time, through simple assignments,
 * string interpolation / concatenation, and calls on tainted data.
 * It will miss taint that flows through object properties, arrays,
 * callbacks, promises, re-exports, or other files, and it can produce
 * false positives on coincidental variable-name matches. Treat every
 * finding as a lead for a human to confirm, never as proof of a
 * vulnerability on its own.
 *
 * Parameterized-query placeholders (`?` and `$1`-style params) are
 * treated as NOT tainted: a value passed only as a bound parameter of
 * a parameterized query is not flagged.
 *
 * Pure module: no imports at all.
 */

export interface TaintFinding {
  file: string;
  line: number;
  sink: string;
  source: string;
  severity: 'high' | 'medium';
  cwe: string;
  message: string;
}

interface TaintInfo {
  source: string;
  line: number;
}

/** Function parameter names treated as tainted sources. */
const PARAM_SOURCE_RE = /^(userInput|input|data|payload|userData|formData)$/i;

/** Wrappers whose output is treated as sanitized (no longer tainted). */
const SANITIZER_CALL_RE =
  /(?:encodeURIComponent|encodeURI|escape|Number|parseInt|parseFloat)\s*\([^)]*\)/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Remove sanitizer-wrapped fragments so a tainted value inside one no longer counts. */
function stripSanitized(expr: string): string {
  return expr.replace(SANITIZER_CALL_RE, '""');
}

/**
 * Return a label for a direct source occurring in `expr`, or null.
 * Checked on the sanitizer-stripped expression, so a source wrapped in
 * encodeURIComponent(...) does not count as tainted here.
 */
function sourceInExpr(expr: string): string | null {
  const clean = stripSanitized(expr);
  const req = clean.match(/req\.(body|params|query|headers)\b/);
  if (req) return `req.${req[1]}`;
  if (/\bprocess\.env\b/.test(clean)) return 'process.env';
  if (/\bfs\.promises\.readFile\b/.test(clean)) return 'fs.promises.readFile';
  if (/\bfs\.readFileSync\b/.test(clean)) return 'fs.readFileSync';
  if (/\b(?:db|pool|client)\.query\b/.test(clean)) return 'db.query result';
  if (/\bprisma\.\$queryRaw\b/.test(clean)) return 'prisma.$queryRaw result';
  if (/\bknex\.raw\b/.test(clean)) return 'knex.raw result';
  return null;
}

/** Name of a tainted variable occurring in `expr`, or null. */
function taintedVarInExpr(
  expr: string,
  taint: Map<string, TaintInfo>,
): string | null {
  const clean = stripSanitized(expr);
  for (const name of taint.keys()) {
    if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(clean)) return name;
  }
  return null;
}

/** Taint information for an expression: its source label, or null if clean. */
function taintInfo(
  expr: string,
  taint: Map<string, TaintInfo>,
): { source: string } | null {
  const direct = sourceInExpr(expr);
  if (direct) return { source: direct };
  const name = taintedVarInExpr(expr, taint);
  if (name) {
    const info = taint.get(name);
    if (info) return { source: info.source };
  }
  return null;
}

/**
 * Return the first argument of a call, given the text after the opening
 * parenthesis. Splits on the first comma at bracket depth 0 outside of
 * string / template literals.
 */
function firstArgument(args: string): string {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return args.slice(0, i);
      depth--;
    } else if (ch === ',' && depth === 0) {
      return args.slice(0, i);
    }
  }
  return args;
}

/** Split a destructured `{ a, b: c }` / `[a, b]` list into bound names. */
function destructuredNames(inner: string): string[] {
  const names: string[] = [];
  for (const part of inner.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // `b: alias` binds `alias`; `a = default` binds `a`.
    const afterColon = trimmed.includes(':')
      ? trimmed.slice(trimmed.indexOf(':') + 1)
      : trimmed;
    const name = afterColon
      .split('=')[0]
      .trim()
      .replace(/^\.{3}/, '');
    if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
  }
  return names;
}

/** Seed taint from function parameters whose names look like user input. */
function seedFunctionParams(
  line: string,
  lineNo: number,
  taint: Map<string, TaintInfo>,
): void {
  if (!/\bfunction\b/.test(line) && !/=>/.test(line)) return;
  const open = line.indexOf('(');
  const close = line.indexOf(')', open + 1);
  if (open === -1 || close === -1) return;
  // Ignore call sites such as `app.get('/x', (req, res) => ...)` where the
  // first '(' belongs to the outer call, not to the function itself.
  const before = line.slice(0, open);
  if (!/\bfunction\b/.test(before) && !/=>/.test(line.slice(close)) && !before.trimEnd().endsWith('=')) {
    // Arrow functions written as `(a) =>` still reach here via the `=>`
    // check below; anything else without a function keyword is skipped.
    if (!/^\s*(?:export\s+)?(?:async\s+)?[A-Za-z_$][\w$]*\s*$/.test(before)) return;
  }
  const paramsText = line.slice(open + 1, close);
  for (const raw of paramsText.split(',')) {
    const param = raw.trim();
    if (!param) continue;
    if (param.startsWith('{') || param.startsWith('[')) {
      const inner = param.replace(/^[{[]/, '').replace(/[}\]]$/, '');
      for (const name of destructuredNames(inner)) {
        if (PARAM_SOURCE_RE.test(name)) {
          taint.set(name, { source: name, line: lineNo });
        }
      }
      continue;
    }
    const name = param
      .split(':')[0]
      .split('=')[0]
      .trim()
      .replace(/^\.{3}/, '')
      .replace(/\?$/, '');
    if (PARAM_SOURCE_RE.test(name)) {
      taint.set(name, { source: name, line: lineNo });
    }
  }
}

/**
 * Update the taint map from assignments on this line:
 * `const/let/var x = <tainted expr>`, `x = <tainted expr>`,
 * `x += <tainted expr>`, and destructuring from a tainted/source value.
 * Reassigning a variable to a clean value clears its taint.
 */
function processAssignment(
  line: string,
  lineNo: number,
  taint: Map<string, TaintInfo>,
): void {
  // Destructuring: const { a, b } = <expr>  /  const [a, b] = <expr>
  const destructure = line.match(
    /^\s*(?:const|let|var)\s*[{[]\s*([^}\]]+?)\s*[}\]]\s*=\s*(.+?)\s*;?\s*$/,
  );
  if (destructure) {
    const info = taintInfo(destructure[2], taint);
    for (const name of destructuredNames(destructure[1])) {
      if (info) taint.set(name, { source: info.source, line: lineNo });
      else taint.delete(name);
    }
    return;
  }

  // Simple assignment, with an optional TypeScript type annotation.
  const assign = line.match(
    /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?(\+?=)\s*(.+?)\s*;?\s*$/,
  );
  if (!assign) return;
  const name = assign[1];
  const op = assign[2];
  const rhs = assign[3];
  // Skip comparisons and lines that are not assignments (e.g. `if (x == y)`).
  if (line.includes('==')) return;
  if (op === '+=') {
    const info = taintInfo(rhs, taint);
    if (info) taint.set(name, { source: info.source, line: lineNo });
    // `x += clean` leaves existing taint on `x` untouched.
    return;
  }
  const info = taintInfo(rhs, taint);
  if (info) taint.set(name, { source: info.source, line: lineNo });
  else taint.delete(name);
}

function pushFinding(
  findings: TaintFinding[],
  file: string,
  lineNo: number,
  sink: string,
  source: string,
  severity: 'high' | 'medium',
  cwe: string,
  message: string,
): void {
  findings.push({ file, line: lineNo, sink, source, severity, cwe, message });
}

/** Check one line for every sink type and append any findings. */
function checkSinks(
  line: string,
  lineNo: number,
  file: string,
  taint: Map<string, TaintInfo>,
  findings: TaintFinding[],
): void {
  // --- SQL query construction (CWE-89) ---
  const sql = line.match(
    /\b((?:db|pool|client)\.query|prisma\.\$queryRaw|knex\.raw)\s*\(/,
  );
  if (sql && sql.index !== undefined) {
    const argsStart = line.indexOf('(', sql.index);
    const args = line.slice(argsStart + 1);
    const first = firstArgument(args).trim();
    // Parameterized query: a plain string literal with a `?` / `$1`
    // placeholder and bound parameters is NOT tainted.
    const parameterized =
      (first.startsWith("'") || first.startsWith('"')) &&
      (first.includes('?') || /\$\d/.test(first));
    if (!parameterized) {
      const info = taintInfo(first, taint);
      if (info) {
        pushFinding(
          findings,
          file,
          lineNo,
          sql[1],
          info.source,
          'high',
          'CWE-89',
          `Tainted data from ${info.source} reaches SQL query (${sql[1]}) — possible SQL injection. Use a parameterized query with bound parameters instead.`,
        );
      }
    }
  }

  // --- Command execution (CWE-78) ---
  const cmd = line.match(/\b(exec|execSync|spawn|execFile)\s*\(/);
  if (cmd && cmd.index !== undefined) {
    const args = line.slice(line.indexOf('(', cmd.index) + 1);
    const info = taintInfo(args, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        cmd[1],
        info.source,
        'high',
        'CWE-78',
        `Tainted data from ${info.source} reaches ${cmd[1]}() — possible OS command injection. Avoid shell execution with untrusted input.`,
      );
    }
  }

  // --- Code execution: eval / new Function (CWE-95) ---
  const evalMatch = line.match(/\beval\s*\(/);
  if (evalMatch && evalMatch.index !== undefined) {
    const args = line.slice(line.indexOf('(', evalMatch.index) + 1);
    const info = taintInfo(args, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        'eval',
        info.source,
        'high',
        'CWE-95',
        `Tainted data from ${info.source} reaches eval() — possible code injection. Do not evaluate untrusted input.`,
      );
    }
  }
  const fnMatch = line.match(/\bnew\s+Function\s*\(/);
  if (fnMatch && fnMatch.index !== undefined) {
    const args = line.slice(line.indexOf('(', fnMatch.index) + 1);
    const info = taintInfo(args, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        'new Function',
        info.source,
        'high',
        'CWE-95',
        `Tainted data from ${info.source} reaches new Function() — possible code injection. Do not build code from untrusted input.`,
      );
    }
  }

  // --- Cross-site scripting (CWE-79) ---
  const inner = line.match(/\.innerHTML\s*=\s*(.+?)\s*;?\s*$/);
  if (inner) {
    const info = taintInfo(inner[1], taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        'innerHTML',
        info.source,
        'high',
        'CWE-79',
        `Tainted data from ${info.source} reaches innerHTML — possible cross-site scripting (XSS). Use textContent or escape the value first.`,
      );
    }
  }
  const docWrite = line.match(/\bdocument\.write\s*\(/);
  if (docWrite && docWrite.index !== undefined) {
    const args = line.slice(line.indexOf('(', docWrite.index) + 1);
    const info = taintInfo(args, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        'document.write',
        info.source,
        'high',
        'CWE-79',
        `Tainted data from ${info.source} reaches document.write() — possible cross-site scripting (XSS).`,
      );
    }
  }
  const insertHtml = line.match(/\.insertAdjacentHTML\s*\(/);
  if (insertHtml && insertHtml.index !== undefined) {
    const args = line.slice(line.indexOf('(', insertHtml.index) + 1);
    const info = taintInfo(args, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        'insertAdjacentHTML',
        info.source,
        'high',
        'CWE-79',
        `Tainted data from ${info.source} reaches insertAdjacentHTML() — possible cross-site scripting (XSS).`,
      );
    }
  }

  // --- Filesystem path operations (CWE-22) ---
  const fsMatch = line.match(
    /\b(?:fs\.)?(readFile|writeFile|unlink|createReadStream)\s*\(/,
  );
  if (fsMatch && fsMatch.index !== undefined) {
    const argsStart = line.indexOf('(', fsMatch.index);
    const first = firstArgument(line.slice(argsStart + 1)).trim();
    const info = taintInfo(first, taint);
    if (info) {
      const sink = line.includes('fs.') ? `fs.${fsMatch[1]}` : fsMatch[1];
      pushFinding(
        findings,
        file,
        lineNo,
        sink,
        info.source,
        'medium',
        'CWE-22',
        `Tainted data from ${info.source} reaches filesystem path in ${sink}() — possible path traversal. Validate and confine the path first.`,
      );
    }
  }

  // --- Server-side request forgery (CWE-918) ---
  const fetchMatch = line.match(/\bfetch\s*\(/);
  if (fetchMatch && fetchMatch.index !== undefined) {
    const argsStart = line.indexOf('(', fetchMatch.index);
    const first = firstArgument(line.slice(argsStart + 1)).trim();
    const info = taintInfo(first, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        'fetch',
        info.source,
        'medium',
        'CWE-918',
        `Tainted data from ${info.source} builds the URL passed to fetch() — possible server-side request forgery (SSRF). Validate the URL against an allowlist first.`,
      );
    }
  }
  const axiosMatch = line.match(/\baxios\.(get|post|put|patch|delete|request)\s*\(/);
  if (axiosMatch && axiosMatch.index !== undefined) {
    const argsStart = line.indexOf('(', axiosMatch.index);
    const first = firstArgument(line.slice(argsStart + 1)).trim();
    const info = taintInfo(first, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        `axios.${axiosMatch[1]}`,
        info.source,
        'medium',
        'CWE-918',
        `Tainted data from ${info.source} builds the URL passed to axios.${axiosMatch[1]}() — possible server-side request forgery (SSRF). Validate the URL against an allowlist first.`,
      );
    }
  }
  const httpMatch = line.match(/\b(https?)\.get\s*\(/);
  if (httpMatch && httpMatch.index !== undefined) {
    const argsStart = line.indexOf('(', httpMatch.index);
    const first = firstArgument(line.slice(argsStart + 1)).trim();
    const info = taintInfo(first, taint);
    if (info) {
      pushFinding(
        findings,
        file,
        lineNo,
        `${httpMatch[1]}.get`,
        info.source,
        'medium',
        'CWE-918',
        `Tainted data from ${info.source} builds the URL passed to ${httpMatch[1]}.get() — possible server-side request forgery (SSRF). Validate the URL against an allowlist first.`,
      );
    }
  }
}

/**
 * Scan file content for taint-flow findings.
 * `filePath` is recorded verbatim on every finding.
 */
export function scanFileContent(filePath: string, content: string): TaintFinding[] {
  const findings: TaintFinding[] = [];
  const taint = new Map<string, TaintInfo>();
  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    seedFunctionParams(line, lineNo, taint);
    processAssignment(line, lineNo, taint);
    checkSinks(line, lineNo, filePath, taint, findings);
  });
  return findings;
}

/** Scan content with no file path (`file` is '' on every finding). */
export function scanTaint(content: string): TaintFinding[] {
  return scanFileContent('', content);
}
