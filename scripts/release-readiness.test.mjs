import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { checkRelease, run } from './release-readiness.mjs';

function fixture(version = '2.4.0') {
  return {
    manifest: { name: 'repo-pulse-ai', version },
    lockfile: { name: 'repo-pulse-ai', version, packages: { '': { name: 'repo-pulse-ai', version } } },
    changelog: '# Changelog\n\n## [' + version + '] - 2026-12-05\n',
  };
}
function withFixture(t, values = fixture()) {
  const dir = mkdtempSync(join(tmpdir(), 'repopulse-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(values.manifest));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(values.lockfile));
  writeFileSync(join(dir, 'CHANGELOG.md'), values.changelog);
  return dir;
}
const silent = { log() {}, error() {} };

test('accepts aligned package and lock metadata', () => assert.deepEqual(checkRelease(fixture()), []));
test('reports both independent lockfile version mismatches', () => {
  const input = fixture();
  input.lockfile.version = '2.3.0';
  input.lockfile.packages[''].version = '2.2.0';
  assert.equal(checkRelease(input).length, 2);
});
test('reports both lockfile name mismatches', () => {
  const input = fixture();
  input.lockfile.name = input.lockfile.packages[''].name = 'unrelated-package';
  assert.equal(checkRelease(input).length, 2);
});
test('requires an exact level-two changelog release heading', () => {
  const input = fixture();
  input.changelog = '### [2.4.0]\n## [2.4.01]\n## 2.4.00\n';
  assert.match(checkRelease(input)[0], /missing a release heading/);
});
test('supports prerelease and build identifiers', () => assert.deepEqual(checkRelease(fixture('2.4.0-rc.1+build.7')), []));
test('reports an invalid manifest version', () => assert.match(checkRelease(fixture('latest'))[0], /valid release version/));
test('handles malformed JSON and missing input files', t => {
  const dir = withFixture(t);
  writeFileSync(join(dir, 'package-lock.json'), '{');
  assert.equal(run([dir], silent), 2);
  rmSync(join(dir, 'package-lock.json'));
  assert.equal(run([dir], silent), 2);
});
test('returns status 1 for stale metadata and 0 for good metadata through the CLI', t => {
  const dir = withFixture(t);
  const entry = fileURLToPath(new URL('./release-readiness.mjs', import.meta.url));
  let result = spawnSync(process.execPath, [entry, dir], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /repo-pulse-ai@2.4.0/);
  writeFileSync(join(dir, 'CHANGELOG.md'), '## [2.1.0]\n');
  result = spawnSync(process.execPath, [entry, dir], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing a release heading for 2.4.0/);
});
