import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function checkRelease({ manifest, lockfile, changelog }) {
  const issues = [];
  const version = manifest?.version;
  if (typeof version !== 'string' || !versionPattern.test(version)) {
    issues.push('package.json must declare a valid release version');
  } else {
    if (version !== lockfile?.version) issues.push('package-lock.json top-level version does not match package.json');
    if (version !== lockfile?.packages?.['']?.version) issues.push('package-lock.json root package version does not match package.json');
    const escaped = version.replace(/[.*+?^$(){}|\[\]\\]/g, '\\$&');
    const heading = new RegExp('^##\\s+(?:\\[' + escaped + '\\]|' + escaped + ')(?=\\s|$)', 'm');
    if (!heading.test(changelog)) issues.push('CHANGELOG.md is missing a release heading for ' + version);
  }
  if (typeof manifest?.name !== 'string' || !manifest.name.trim()) {
    issues.push('package.json must declare a package name');
  } else {
    if (manifest.name !== lockfile?.name) issues.push('package-lock.json top-level name does not match package.json');
    if (manifest.name !== lockfile?.packages?.['']?.name) issues.push('package-lock.json root package name does not match package.json');
  }
  return issues;
}

function read(root, name, parse = false) {
  try {
    const content = readFileSync(resolve(root, name), 'utf8');
    return parse ? JSON.parse(content) : content;
  } catch (error) {
    throw new Error(name + ': ' + (error.code || 'invalid JSON'));
  }
}

export function run(args, out = console) {
  if (args.length > 1 || args.some(arg => arg.startsWith('-'))) {
    out.error('Usage: node scripts/release-readiness.mjs [repository-directory]');
    return 2;
  }
  try {
    const root = args[0] ?? '.';
    const manifest = read(root, 'package.json', true);
    const lockfile = read(root, 'package-lock.json', true);
    const changelog = read(root, 'CHANGELOG.md');
    const issues = checkRelease({ manifest, lockfile, changelog });
    if (issues.length) {
      for (const issue of issues) out.error('FAIL: ' + issue);
      return 1;
    }
    out.log('Release metadata ready: ' + manifest.name + '@' + manifest.version);
    return 0;
  } catch (error) {
    out.error('ERROR: ' + error.message);
    return 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = run(process.argv.slice(2));
}
