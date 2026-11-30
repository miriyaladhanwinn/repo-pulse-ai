/**
 * Shannon-entropy secret detector.
 *
 * Pure module — no imports, no I/O, no network.
 *
 * Honest limits: entropy is a HEURISTIC, not proof that a token is a
 * secret. A high-entropy string may be a hash, an ID, or random test data,
 * and a real secret may have low entropy (a short password, a structured
 * key). Findings are therefore severity 'high' and NEVER 'critical', and
 * this detector must be combined with pattern-based checks (known key
 * formats, provider prefixes) and human review before any token is acted
 * on. Findings carry the redacted token (first four characters plus
 * '[REDACTED]') in `token`; the unredacted string is also carried in
 * `rawToken` ONLY so the guardrail can replace it in `sanitizedContent`
 * (see PATCH-guardrail-wiring.md) — never log, print, persist, or
 * serialise `rawToken` anywhere.
 *
 * Thresholds:
 * - General tokens: entropy >= 4.5 bits/char AND length >= 20. A uniform
 *   base64 alphabet (64 symbols) tops out at 6.0 bits/char, so 4.5 sits
 *   well above ordinary identifiers and prose while catching dense
 *   random-looking strings.
 * - Hex-only tokens: entropy >= 3.8 bits/char. A hex alphabet has only
 *   16 symbols, so its theoretical maximum is log2(16) = 4.0 bits/char
 *   and 4.5 is unreachable for any hex string; 3.8 is the equivalent
 *   "near-uniform over its alphabet" bar for hex.
 *
 * Allowlist / rejection rationale (false-positive control):
 * - Tokens containing 'example', 'test', 'sample', 'placeholder' or
 *   'xxxx' are documentation or fixture data, not live secrets.
 * - Repeated-character runs (>= 6, e.g. 'aaaaaaaa') and all-digit
 *   tokens have near-zero entropy in practice and are padding/IDs.
 * - UUIDs, URLs and file paths are structured data, not secrets.
 * - 40-char hex strings in 'package-lock.json' are lockfile content
 *   hashes (integrity fields), not credentials.
 * - Dictionary-like tokens (>= 60% lowercase letters forming long
 *   lowercase runs, or containing common English substrings) are
 *   English words/identifiers, not random secrets.
 */

export interface EntropyFinding {
  line: number;
  /** Redacted form: first 4 chars + '[REDACTED]'. Safe to log/display. */
  token: string;
  /**
   * Original, unredacted token. Exists ONLY so the guardrail can replace
   * it in sanitizedContent (see PATCH-guardrail-wiring.md). NEVER log,
   * print, persist, or serialise this field.
   */
  rawToken: string;
  entropy: number;
  severity: 'high';
}

const MIN_TOKEN_LENGTH = 20;
const ENTROPY_THRESHOLD = 4.5;
const HEX_ENTROPY_THRESHOLD = 3.8;
const MAX_REPEATED_RUN = 6;

const ALLOWLIST_SUBSTRINGS = ['example', 'test', 'sample', 'placeholder', 'xxxx'];

const COMMON_ENGLISH_SUBSTRINGS = [
  'the',
  'and',
  'ing',
  'tion',
  'that',
  'with',
  'have',
  'this',
  'from',
  'function',
  'return',
  'const',
  'import',
  'export',
];

const BASE64_CHARSET = /^[A-Za-z0-9+/=_-]+$/;
const HEX_ONLY = /^[0-9a-fA-F]+$/;
const ALL_DIGITS = /^\d+$/;
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const REPEATED_CHAR_RUN = /(.)\1{5,}/;

/**
 * Shannon entropy in bits per character over the token's character
 * distribution. Returns 0 for empty input.
 */
export function shannonEntropy(token: string): number {
  if (token.length === 0) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (const ch of token) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function longestLowercaseRun(token: string): number {
  let longest = 0;
  let current = 0;
  for (const ch of token) {
    if (ch >= 'a' && ch <= 'z') {
      current += 1;
      if (current > longest) {
        longest = current;
      }
    } else {
      current = 0;
    }
  }
  return longest;
}

/**
 * Small lowercase-run heuristic, not a dictionary: a token is
 * dictionary-like when most of its characters are lowercase letters
 * forming long unbroken lowercase runs, or when a long lowercase
 * stretch contains common English substrings.
 */
function looksLikeDictionaryWord(token: string): boolean {
  let lowercaseCount = 0;
  for (const ch of token) {
    if (ch >= 'a' && ch <= 'z') {
      lowercaseCount += 1;
    }
  }
  const lowercaseRatio = lowercaseCount / token.length;
  if (lowercaseRatio < 0.6) {
    return false;
  }
  if (longestLowercaseRun(token) >= 10) {
    return true;
  }
  const lower = token.toLowerCase();
  return COMMON_ENGLISH_SUBSTRINGS.some((word) => lower.includes(word));
}

function isFilePath(token: string): boolean {
  if (
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('/')
  ) {
    return true;
  }
  // Contains '/' and ends with a file extension, e.g. 'dir/somefile.txt'.
  return /\/[^/\s]*\.[A-Za-z0-9]{1,10}$/.test(token);
}

function redact(token: string): string {
  return `${token.slice(0, 4)}[REDACTED]`;
}

/**
 * Extract candidate tokens from one line: the contents of quoted
 * strings (single, double or backtick, split on whitespace) and bare
 * runs of base64/hex characters. URLs and multi-segment file paths are
 * stripped before bare-token extraction so their fragments are not
 * mistaken for secrets.
 */
function extractCandidates(line: string): string[] {
  const candidates: string[] = [];

  const quotedPattern = /"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`/g;
  for (const match of line.matchAll(quotedPattern)) {
    const inner = match[1] ?? match[2] ?? match[3] ?? '';
    for (const piece of inner.split(/\s+/)) {
      if (piece.length > 0) {
        candidates.push(piece);
      }
    }
  }

  const stripped = line
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(quotedPattern, ' ')
    .replace(/\b(?:\.{1,2}\/|\/)(?:[\w.-]+\/)+[\w.-]*/g, ' ');
  for (const match of stripped.matchAll(/[A-Za-z0-9+/=_-]{20,}/g)) {
    candidates.push(match[0]);
  }

  return candidates;
}

/**
 * Scan content for high-entropy candidate secrets. Returns one finding
 * per unique token (first line wins); the token in each finding is
 * redacted and the severity is always 'high', never 'critical'.
 */
export function scanEntropy(content: string, filePath?: string): EntropyFinding[] {
  const findings: EntropyFinding[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/);

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    for (const token of extractCandidates(line)) {
      if (seen.has(token)) {
        continue;
      }
      seen.add(token);

      if (token.length < MIN_TOKEN_LENGTH) {
        continue;
      }

      const lower = token.toLowerCase();
      if (ALLOWLIST_SUBSTRINGS.some((word) => lower.includes(word))) {
        continue;
      }
      if (REPEATED_CHAR_RUN.test(token)) {
        continue;
      }
      if (ALL_DIGITS.test(token)) {
        continue;
      }
      if (UUID_PATTERN.test(token)) {
        continue;
      }
      if (token.includes('://') || lower.startsWith('www.')) {
        continue;
      }
      if (isFilePath(token)) {
        continue;
      }
      if (
        filePath !== undefined &&
        filePath.endsWith('package-lock.json') &&
        /^[0-9a-fA-F]{40}$/.test(token)
      ) {
        continue;
      }
      if (!BASE64_CHARSET.test(token)) {
        continue;
      }
      if (looksLikeDictionaryWord(token)) {
        continue;
      }

      const entropy = shannonEntropy(token);
      const threshold = HEX_ONLY.test(token)
        ? HEX_ENTROPY_THRESHOLD
        : ENTROPY_THRESHOLD;
      if (entropy < threshold) {
        continue;
      }

      findings.push({
        line: lineNumber,
        token: redact(token),
        rawToken: token,
        entropy,
        severity: 'high',
      });
    }
  });

  return findings;
}
