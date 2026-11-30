/**
 * Dependency / CVE audit via the OSV API (https://api.osv.dev/v1/querybatch).
 *
 * Free, no API key required. Parses lockfiles / manifests for npm, PyPI and
 * Go, then queries OSV in batches and maps each vulnerability to a finding.
 *
 * No runtime dependencies beyond Node built-ins and the global `fetch`
 * (Node 20+).
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export type Ecosystem = 'npm' | 'PyPI' | 'Go';

export interface PackageRef {
  ecosystem: Ecosystem;
  name: string;
  version: string;
}

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

export interface OsvFinding {
  ecosystem: Ecosystem;
  package: string;
  version: string;
  osvId: string;
  cveId: string | undefined;
  summary: string;
  severity: Severity;
  fixedVersion: string | undefined;
}

export interface PackageError {
  package: PackageRef;
  error: string;
}

export interface AuditResult {
  packages: PackageRef[];
  findings: OsvFinding[];
  errors: PackageError[];
}

/** Minimal fetch surface this module needs, so tests can inject a stub. */
export interface FetchLike {
  (
    url: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    headers?: { get(name: string): string | null };
    json(): Promise<unknown>;
  }>;
}

export interface QueryOptions {
  fetchImpl?: FetchLike;
  baseUrl?: string;
}

const DEFAULT_BASE_URL = 'https://api.osv.dev/v1';
const BATCH_SIZE = 50;
const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [500, 1000, 2000];

/* ------------------------------------------------------------------ */
/* Parsers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Parse a package-lock.json (v1, v2 or v3).
 *
 * v1: top-level `dependencies` object, name -> { version }.
 * v2/v3: `packages` object, keys "" (root, skipped) and
 * "node_modules/<name>" — including scoped names
 * ("node_modules/@scope/name") and nested installs
 * ("node_modules/a/node_modules/b").
 */
export function parsePackageLock(content: string): PackageRef[] {
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== 'object' || parsed === null) return [];

  const out: PackageRef[] = [];
  const record = parsed as Record<string, unknown>;

  const packages = record['packages'];
  if (typeof packages === 'object' && packages !== null) {
    for (const [key, value] of Object.entries(
      packages as Record<string, unknown>,
    )) {
      if (key === '') continue; // root package
      if (!key.startsWith('node_modules/')) continue;
      // Nested installs: "node_modules/a/node_modules/b" -> "b".
      const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
      if (!name) continue;
      const version = readVersion(value);
      if (version !== undefined) out.push({ ecosystem: 'npm', name, version });
    }
    return out;
  }

  const dependencies = record['dependencies'];
  if (typeof dependencies === 'object' && dependencies !== null) {
    for (const [name, value] of Object.entries(
      dependencies as Record<string, unknown>,
    )) {
      const version = readVersion(value);
      if (version !== undefined) out.push({ ecosystem: 'npm', name, version });
    }
  }
  return out;
}

function readVersion(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const version = (value as Record<string, unknown>)['version'];
  return typeof version === 'string' && version !== '' ? version : undefined;
}

/**
 * Parse a package.json. Direct dependencies from BOTH `dependencies` and
 * `devDependencies` are included — a vulnerability in a dev dependency is
 * still a vulnerability in the repo.
 */
export function parsePackageJson(content: string): PackageRef[] {
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== 'object' || parsed === null) return [];
  const record = parsed as Record<string, unknown>;
  const out: PackageRef[] = [];
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = record[field];
    if (typeof deps !== 'object' || deps === null) continue;
    for (const [name, version] of Object.entries(
      deps as Record<string, unknown>,
    )) {
      // Only pinned versions count: ranges (^, ~, >=, *, latest, URLs, ...)
      // are not exact versions OSV can be queried for.
      if (typeof version === 'string' && isPinnedVersion(version)) {
        out.push({ ecosystem: 'npm', name, version });
      }
    }
  }
  return out;
}

/** True for an exact version such as "1.2.3" (optionally with a leading v). */
function isPinnedVersion(version: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version.trim());
}

/**
 * Parse a requirements.txt. Accepts `name==version` and
 * `name[extra]==version`. Blank lines, `#` comments and flags
 * (`-r`, `--index-url`, `--extra-index-url`, etc.) are ignored.
 */
export function parseRequirementsTxt(content: string): PackageRef[] {
  const out: PackageRef[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('-')) continue;
    // name, optional [extras], ==, version (up to whitespace / ';' marker).
    const match = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?==\s*([^\s;]+)/.exec(line);
    if (match === null) continue;
    const name = match[1] as string;
    const version = match[2] as string;
    if (name !== '' && version !== '') {
      out.push({ ecosystem: 'PyPI', name, version });
    }
  }
  return out;
}

/**
 * Parse a go.mod. Handles `require` blocks and single-line
 * `require <module> <version>`. The leading 'v' is stripped from versions
 * (OSV Go versions carry no 'v' prefix).
 */
export function parseGoMod(content: string): PackageRef[] {
  const out: PackageRef[] = [];
  let inRequireBlock = false;
  for (const rawLine of content.split(/\r?\n/)) {
    // Strip trailing line comments.
    const line = rawLine.split('//')[0]?.trim() ?? '';
    if (line === '') continue;
    if (line === 'require (') {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && line === ')') {
      inRequireBlock = false;
      continue;
    }
    if (inRequireBlock) {
      const entry = parseGoRequireEntry(line);
      if (entry !== undefined) out.push(entry);
      continue;
    }
    if (line.startsWith('require ')) {
      const entry = parseGoRequireEntry(line.slice('require '.length).trim());
      if (entry !== undefined) out.push(entry);
    }
  }
  return out;
}

function parseGoRequireEntry(text: string): PackageRef | undefined {
  const parts = text.split(/\s+/).filter((p) => p !== '');
  if (parts.length < 2) return undefined;
  const name = parts[0] as string;
  const rawVersion = parts[1] as string;
  if (name === '' || rawVersion === '') return undefined;
  // OSV Go versions have no leading 'v'.
  const version = rawVersion.startsWith('v') ? rawVersion.slice(1) : rawVersion;
  return { ecosystem: 'Go', name, version };
}

/**
 * Parse every supported lockfile / manifest found in `dir`:
 * package-lock.json, package.json, requirements.txt / requirements*.txt,
 * go.mod. Results are deduped by ecosystem+name+version.
 *
 * Never throws for a missing file (it is skipped silently). Throws on
 * malformed JSON in a file that does exist.
 */
export function parseLockfiles(dir: string): PackageRef[] {
  const out: PackageRef[] = [];
  const seen = new Set<string>();

  const addAll = (refs: PackageRef[]): void => {
    for (const ref of refs) {
      const key = `${ref.ecosystem}\0${ref.name}\0${ref.version}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(ref);
      }
    }
  };

  const readIfPresent = (filename: string): string | undefined => {
    const path = join(dir, filename);
    if (!existsSync(path)) return undefined;
    return readFileSync(path, 'utf8');
  };

  const lockContent = readIfPresent('package-lock.json');
  if (lockContent !== undefined) addAll(parsePackageLock(lockContent));

  const packageContent = readIfPresent('package.json');
  if (packageContent !== undefined) addAll(parsePackageJson(packageContent));

  // requirements.txt and any requirements*.txt (e.g. requirements-dev.txt).
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (/^requirements.*\.txt$/.test(entry)) {
      const content = readIfPresent(entry);
      if (content !== undefined) addAll(parseRequirementsTxt(content));
    }
  }

  const goModContent = readIfPresent('go.mod');
  if (goModContent !== undefined) addAll(parseGoMod(goModContent));

  return out;
}

/* ------------------------------------------------------------------ */
/* OSV query                                                           */
/* ------------------------------------------------------------------ */

interface OsvSeverityEntry {
  type?: unknown;
  score?: unknown;
}

interface OsvVuln {
  id?: unknown;
  summary?: unknown;
  aliases?: unknown;
  severity?: unknown;
  database_specific?: unknown;
  affected?: unknown;
}

interface OsvQueryResult {
  vulns?: unknown;
}

interface OsvBatchResponse {
  results?: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(response: {
  headers?: { get(name: string): string | null };
}): number | undefined {
  const raw = response.headers?.get('Retry-After') ?? null;
  if (raw === null || raw === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return undefined;
}

function deriveSeverity(vuln: OsvVuln): Severity {
  // 1. CVSS score, when the record states one. Never invent a severity.
  if (Array.isArray(vuln.severity)) {
    const entries = vuln.severity as OsvSeverityEntry[];
    const cvss =
      entries.find(
        (e) => typeof e.type === 'string' && e.type.toUpperCase().startsWith('CVSS'),
      ) ?? entries[0];
    if (cvss !== undefined) {
      const score = Number(cvss.score);
      if (Number.isFinite(score) && score > 0) {
        if (score >= 9) return 'critical';
        if (score >= 7) return 'high';
        if (score >= 4) return 'medium';
        return 'low';
      }
    }
  }
  // 2. A severity label the database itself states.
  if (
    typeof vuln.database_specific === 'object' &&
    vuln.database_specific !== null
  ) {
    const stated = (vuln.database_specific as Record<string, unknown>)[
      'severity'
    ];
    if (typeof stated === 'string') {
      const lowered = stated.toLowerCase();
      if (
        lowered === 'critical' ||
        lowered === 'high' ||
        lowered === 'medium' ||
        lowered === 'low'
      ) {
        return lowered;
      }
    }
  }
  // 3. The record states no severity.
  return 'unknown';
}

function firstFixedVersion(vuln: OsvVuln): string | undefined {
  if (!Array.isArray(vuln.affected)) return undefined;
  for (const affected of vuln.affected as Record<string, unknown>[]) {
    if (typeof affected !== 'object' || affected === null) continue;
    const ranges = affected['ranges'];
    if (!Array.isArray(ranges)) continue;
    for (const range of ranges as Record<string, unknown>[]) {
      if (typeof range !== 'object' || range === null) continue;
      const events = range['events'];
      if (!Array.isArray(events)) continue;
      for (const event of events as Record<string, unknown>[]) {
        if (typeof event !== 'object' || event === null) continue;
        const fixed = event['fixed'];
        if (typeof fixed === 'string' && fixed !== '') return fixed;
      }
    }
  }
  return undefined;
}

function mapVulnToFinding(
  pkg: PackageRef,
  vuln: OsvVuln,
): OsvFinding | undefined {
  if (typeof vuln.id !== 'string' || vuln.id === '') return undefined;
  const aliases = Array.isArray(vuln.aliases)
    ? (vuln.aliases as unknown[]).filter(
        (a): a is string => typeof a === 'string',
      )
    : [];
  const cveId = aliases.find((a) => a.startsWith('CVE-'));
  return {
    ecosystem: pkg.ecosystem,
    package: pkg.name,
    version: pkg.version,
    osvId: vuln.id,
    cveId,
    summary: typeof vuln.summary === 'string' ? vuln.summary : '',
    severity: deriveSeverity(vuln),
    fixedVersion: firstFixedVersion(vuln),
  };
}

interface BatchOutcome {
  findings: OsvFinding[];
  errors: PackageError[];
}

async function queryBatch(
  batch: PackageRef[],
  fetchImpl: FetchLike,
  url: string,
): Promise<BatchOutcome> {
  const body = JSON.stringify({
    queries: batch.map((pkg) => ({
      package: { name: pkg.name, ecosystem: pkg.ecosystem },
      version: pkg.version,
    })),
  });

  let lastStatus: number | undefined;
  let lastError: string | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
    } catch (error) {
      // Network failure: record a per-package error and move on.
      const message =
        error instanceof Error ? error.message : String(error);
      return {
        findings: [],
        errors: batch.map((pkg) => ({
          package: pkg,
          error: `OSV request failed: ${message}`,
        })),
      };
    }

    if (response.ok) {
      const data = (await response.json()) as OsvBatchResponse;
      const results = Array.isArray(data.results)
        ? (data.results as OsvQueryResult[])
        : [];
      const findings: OsvFinding[] = [];
      for (let i = 0; i < batch.length; i++) {
        const pkg = batch[i] as PackageRef;
        const result = results[i];
        if (result === undefined) continue;
        const vulns = Array.isArray(result.vulns)
          ? (result.vulns as OsvVuln[])
          : [];
        for (const vuln of vulns) {
          const finding = mapVulnToFinding(pkg, vuln);
          if (finding !== undefined) findings.push(finding);
        }
      }
      return { findings, errors: [] };
    }

    lastStatus = response.status;
    lastError = `OSV request failed with status ${response.status}`;

    // 429: exponential backoff, honouring Retry-After when present.
    if (response.status === 429 && attempt < MAX_RETRIES) {
      const waitMs =
        retryAfterMs(response) ?? (RETRY_DELAYS_MS[attempt] as number);
      await sleep(waitMs);
      continue;
    }
    break;
  }

  // Non-OK status (after any 429 retries): per-package errors, no findings.
  return {
    findings: [],
    errors: batch.map((pkg) => ({
      package: pkg,
      error: lastError ?? `OSV request failed with status ${lastStatus ?? 'unknown'}`,
    })),
  };
}

async function queryOsvDetailed(
  packages: PackageRef[],
  opts: QueryOptions = {},
): Promise<BatchOutcome> {
  const fetchImpl: FetchLike =
    opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
  const url = `${baseUrl.replace(/\/$/, '')}/querybatch`;

  const findings: OsvFinding[] = [];
  const errors: PackageError[] = [];
  for (let i = 0; i < packages.length; i += BATCH_SIZE) {
    const batch = packages.slice(i, i + BATCH_SIZE);
    // A failed batch never fails the whole audit: errors are recorded
    // per package and the next batch still runs.
    const outcome = await queryBatch(batch, fetchImpl, url);
    findings.push(...outcome.findings);
    errors.push(...outcome.errors);
  }
  return { findings, errors };
}

/**
 * Query OSV for the given packages, in batches of 50.
 * Returns only the findings; per-package errors are dropped here —
 * use {@link auditDependencies} when the errors are needed.
 */
export async function queryOsv(
  packages: PackageRef[],
  opts: QueryOptions = {},
): Promise<OsvFinding[]> {
  const { findings } = await queryOsvDetailed(packages, opts);
  return findings;
}

/**
 * Parse the lockfiles / manifests in `dir`, then query OSV for every
 * pinned package found. Never throws because of the network: a failed
 * batch is reported in `errors` and the audit continues.
 */
export async function auditDependencies(
  dir: string,
  opts: QueryOptions = {},
): Promise<AuditResult> {
  const packages = parseLockfiles(dir);
  const { findings, errors } = await queryOsvDetailed(packages, opts);
  return { packages, findings, errors };
}
