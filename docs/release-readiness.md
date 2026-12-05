# Release readiness

Run these commands from the repository root. Both work without installing dependencies or providing cloud credentials.

```bash
node --test scripts/release-readiness.test.mjs
node scripts/release-readiness.mjs
```

The guard checks that the npm manifest and both root lockfile entries agree about the package name and version, and that the changelog contains a level-two heading for that version (for example, `## [2.4.0] - YYYY-MM-DD`).

Exit status: `0` for a pass, `1` for metadata drift, `2` for invalid inputs or unreadable files. The guard is read-only and performs no network requests. Before publishing, still run the regular build and test suite and manually confirm release notes match the code being shipped.
