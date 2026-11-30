import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parsePackageLock,
  parsePackageJson,
  parseRequirementsTxt,
  parseGoMod,
  parseLockfiles,
  queryOsv,
  auditDependencies,
} from '../security/osv-audit.js';
import type { PackageRef } from '../security/osv-audit.js';

/* ------------------------------------------------------------------ */
/* Parsers                                                             */
/* ------------------------------------------------------------------ */

test('parsePackageLock: v1 top-level dependencies', () => {
  const content = JSON.stringify({
    name: 'example',
    version: '1.0.0',
    lockfileVersion: 1,
    dependencies: {
      lodash: { version: '4.17.20' },
      express: { version: '4.18.2' },
      'no-version': {},
    },
  });
  assert.deepEqual(parsePackageLock(content), [
    { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
    { ecosystem: 'npm', name: 'express', version: '4.18.2' },
  ]);
});

test('parsePackageLock: v2/v3 packages incl. scoped and nested entries', () => {
  const content = JSON.stringify({
    name: 'example',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'example', version: '1.0.0' },
      'node_modules/lodash': { version: '4.17.20' },
      'node_modules/@scope/pkg': { version: '2.3.4' },
      'node_modules/a': { version: '1.0.0' },
      'node_modules/a/node_modules/b': { version: '0.9.0' },
      'node_modules/no-version': {},
    },
  });
  assert.deepEqual(parsePackageLock(content), [
    { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
    { ecosystem: 'npm', name: '@scope/pkg', version: '2.3.4' },
    { ecosystem: 'npm', name: 'a', version: '1.0.0' },
    { ecosystem: 'npm', name: 'b', version: '0.9.0' },
  ]);
});

test('parsePackageJson: dependencies and devDependencies, pinned only', () => {
  const content = JSON.stringify({
    name: 'example',
    version: '1.0.0',
    dependencies: {
      lodash: '4.17.20',
      express: '^4.18.2',
      latest: 'latest',
    },
    devDependencies: {
      vitest: '1.2.3',
      ranged: '~2.0.0',
    },
  });
  assert.deepEqual(parsePackageJson(content), [
    { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
    { ecosystem: 'npm', name: 'vitest', version: '1.2.3' },
  ]);
});

test('parseRequirementsTxt: comments, flags, extras, unpinned lines ignored', () => {
  const content = [
    '# a comment',
    '',
    'requests==2.31.0',
    'flask[async]==3.0.0  # trailing comment',
    '-r other-requirements.txt',
    '--index-url https://example.com/simple',
    'numpy>=1.24.0',
    'Django==4.2.7',
    '  ',
  ].join('\n');
  assert.deepEqual(parseRequirementsTxt(content), [
    { ecosystem: 'PyPI', name: 'requests', version: '2.31.0' },
    { ecosystem: 'PyPI', name: 'flask', version: '3.0.0' },
    { ecosystem: 'PyPI', name: 'Django', version: '4.2.7' },
  ]);
});

test('parseGoMod: require block and single-line require, v stripped', () => {
  const content = [
    'module example.com/demo',
    '',
    'go 1.22',
    '',
    'require (',
    '\tgithub.com/spf13/cobra v1.8.0',
    '\tgolang.org/x/text v0.14.0 // indirect',
    ')',
    '',
    'require github.com/pkg/errors v0.9.1',
  ].join('\n');
  assert.deepEqual(parseGoMod(content), [
    { ecosystem: 'Go', name: 'github.com/spf13/cobra', version: '1.8.0' },
    { ecosystem: 'Go', name: 'golang.org/x/text', version: '0.14.0' },
    { ecosystem: 'Go', name: 'github.com/pkg/errors', version: '0.9.1' },
  ]);
});

test('parseLockfiles: reads present files, dedupes, skips missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'osv-audit-test-'));
  try {
    writeFileSync(
      join(dir, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'example', version: '1.0.0' },
          'node_modules/lodash': { version: '4.17.20' },
        },
      }),
    );
    // Same lodash version in package.json: must appear only once.
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { lodash: '4.17.20' },
        devDependencies: { vitest: '1.2.3' },
      }),
    );
    writeFileSync(join(dir, 'requirements.txt'), 'requests==2.31.0\n');
    // go.mod and requirements-dev.txt deliberately absent.
    assert.deepEqual(parseLockfiles(dir), [
      { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
      { ecosystem: 'npm', name: 'vitest', version: '1.2.3' },
      { ecosystem: 'PyPI', name: 'requests', version: '2.31.0' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLockfiles: throws on malformed JSON in an existing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'osv-audit-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{ not json');
    assert.throws(() => parseLockfiles(dir), SyntaxError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Query (local stub server — no live network)                         */
/* ------------------------------------------------------------------ */

/** Canned OSV querybatch handler: lodash 4.17.20 is vulnerable, others clean. */
function stubHandler(
  body: unknown,
): { results: Record<string, unknown>[] } {
  const queries = (body as { queries?: unknown[] }).queries ?? [];
  return {
    results: queries.map((query) => {
      const q = query as {
        package?: { name?: string; ecosystem?: string };
        version?: string;
      };
      if (q.package?.name === 'lodash' && q.version === '4.17.20') {
        return {
          vulns: [
            {
              id: 'OSV-2021-123',
              summary: 'Prototype pollution in lodash',
              aliases: ['CVE-2021-23337', 'GHSA-35jh-r3h4-6jhm'],
              severity: [{ type: 'CVSS_V3', score: '7.2' }],
              database_specific: { severity: 'High' },
              affected: [
                {
                  ranges: [
                    {
                      type: 'SEMVER',
                      events: [{ introduced: '0' }, { fixed: '4.17.21' }],
                    },
                  ],
                },
              ],
            },
          ],
        };
      }
      return {};
    }),
  };
}

test('queryOsv: stub server maps a vulnerable pin to a finding, clean stays clean', async () => {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/querybatch');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stubHandler(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const packages: PackageRef[] = [
      { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
      { ecosystem: 'npm', name: 'express', version: '4.18.2' },
    ];
    const findings = await queryOsv(packages, {
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });
    assert.equal(findings.length, 1);
    const finding = findings[0] as NonNullable<(typeof findings)[number]>;
    assert.equal(finding.ecosystem, 'npm');
    assert.equal(finding.package, 'lodash');
    assert.equal(finding.version, '4.17.20');
    assert.equal(finding.osvId, 'OSV-2021-123');
    assert.equal(finding.cveId, 'CVE-2021-23337');
    assert.equal(finding.severity, 'high');
    assert.equal(finding.summary, 'Prototype pollution in lodash');
    assert.equal(finding.fixedVersion, '4.17.21');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('auditDependencies: stub server end-to-end, no live network', async () => {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stubHandler(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const dir = mkdtempSync(join(tmpdir(), 'osv-audit-test-'));
    try {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ dependencies: { lodash: '4.17.20' } }),
      );
      const result = await auditDependencies(dir, {
        baseUrl: `http://127.0.0.1:${port}/v1`,
      });
      assert.deepEqual(result.packages, [
        { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
      ]);
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0]?.osvId, 'OSV-2021-123');
      assert.deepEqual(result.errors, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('queryOsv: a throwing fetch records errors instead of throwing', async () => {
  const packages: PackageRef[] = [
    { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
  ];
  // queryOsv drops errors by design, so it must resolve with no findings.
  const findings = await queryOsv(packages, {
    fetchImpl: () => Promise.reject(new Error('network down')),
  });
  assert.deepEqual(findings, []);

  // auditDependencies surfaces the per-package error.
  const dir = mkdtempSync(join(tmpdir(), 'osv-audit-test-'));
  try {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ dependencies: { lodash: '4.17.20' } }),
    );
    const result = await auditDependencies(dir, {
      fetchImpl: () => Promise.reject(new Error('network down')),
    });
    assert.deepEqual(result.findings, []);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.package.name, 'lodash');
    assert.match(result.errors[0]?.error ?? '', /network down/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
