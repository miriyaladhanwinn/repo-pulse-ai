import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shannonEntropy, scanEntropy } from '../security/entropy-detector.js';

// All fixtures use obviously-fake tokens only. 'AKIAIOSFODNN7EXAMPLE'
// is the well-known AWS documentation example key, never a real
// credential. No network and no file reads in these tests.

describe('shannonEntropy', () => {
  it('returns ~0 for a single repeated character', () => {
    assert.ok(shannonEntropy('aaaaaaaaaaaaaaaa') < 0.1);
  });

  it('returns 0 for empty input', () => {
    assert.strictEqual(shannonEntropy(''), 0);
  });

  it('returns ~5.0 bits/char for a uniform 32-char base64 string', () => {
    // 32 distinct characters, so entropy is exactly log2(32) = 5.0.
    // (The commonly quoted example 'K7mQ9xR2vL8nP4wT6yU1aB3cD5eF0gH'
    // is only 31 characters with repeated symbols, ~4.95 bits/char,
    // so this test uses an all-distinct 32-char token instead.)
    const token = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z';
    assert.strictEqual(token.length, 32);
    assert.strictEqual(new Set(token).size, 32);
    const entropy = shannonEntropy(token);
    assert.ok(entropy >= 5.0 - 0.01, `expected >= 5.0, got ${entropy}`);
  });
});

describe('scanEntropy detection', () => {
  it('catches a planted high-entropy bare 40-char mixed-case string', () => {
    const secret = 'Xk9mQ2vL8nP4wT6yU1aB3cD5eF7gH0jK2mN4pQ';
    const findings = scanEntropy(`const apiKey = ${secret};`);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].line, 1);
    // The finding must never carry the full candidate secret.
    assert.strictEqual(findings[0].token, 'Xk9m[REDACTED]');
    assert.ok(!findings[0].token.includes(secret.slice(4)));
    // rawToken carries the original string so the guardrail can redact
    // it from sanitizedContent; it must never be logged or persisted.
    assert.strictEqual(findings[0].rawToken, secret);
    assert.strictEqual(findings[0].severity, 'high');
    assert.ok(findings[0].entropy >= 4.5);
  });

  it('catches a random 32-char hex token', () => {
    // Hex has only 16 symbols (max 4.0 bits/char), so it is judged
    // against the lower hex threshold, not the 4.5 general threshold.
    const hex = '9f3a7c1e5b8d2046a1c9e7f3b5d8a2c6';
    const findings = scanEntropy(`const hash = "${hex}";`);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].token, '9f3a[REDACTED]');
    assert.strictEqual(findings[0].severity, 'high');
    assert.ok(findings[0].entropy >= 3.8);
  });

  it('dedupes: one finding per unique token, first line wins', () => {
    const secret = 'Xk9mQ2vL8nP4wT6yU1aB3cD5eF7gH0jK2mN4pQ';
    const findings = scanEntropy(
      `const a = ${secret};\nconst b = ${secret};\n`,
    );
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].line, 1);
  });
});

describe('scanEntropy false positives', () => {
  it('does not flag clean code with English identifiers', () => {
    const code = [
      'function calculateTotal(items) {',
      '  const total = items.reduce((sum, item) => sum + item.price, 0);',
      '  return total;',
      '}',
    ].join('\n');
    assert.deepStrictEqual(scanEntropy(code), []);
  });

  it('does not flag English prose lines', () => {
    const prose =
      '// This is a very long explanation of how the function works in plain English for readers';
    assert.deepStrictEqual(scanEntropy(prose), []);
  });

  it('does not flag a UUID', () => {
    const findings = scanEntropy(
      'const id = "123e4567-e89b-12d3-a456-426614174000";',
    );
    assert.deepStrictEqual(findings, []);
  });

  it('does not flag lockfile hashes when the file is package-lock.json', () => {
    const content = [
      '"node_modules/example": {',
      '  "resolved": "https://registry.npmjs.org/example/-/example-1.0.0.tgz",',
      '  "integrity": "9f3a7c1e5b8d2046a1c9e7f3b5d8a2c6e4f7a1b8",',
      '}',
    ].join('\n');
    assert.deepStrictEqual(scanEntropy(content, 'package-lock.json'), []);
    // The same hash IS flagged without the lockfile path, proving the
    // exception is scoped to package-lock.json and not a blanket skip.
    const withoutPath = scanEntropy(content);
    assert.strictEqual(withoutPath.length, 1);
    assert.strictEqual(withoutPath[0].token, '9f3a[REDACTED]');
  });

  it('does not flag the documented example key', () => {
    const findings = scanEntropy(
      'const exampleKey = "AKIAIOSFODNN7EXAMPLE";',
    );
    assert.deepStrictEqual(findings, []);
  });

  it('does not flag repeated-character or all-digit tokens', () => {
    assert.deepStrictEqual(
      scanEntropy('const pad = "aaaaaaaaaaaaaaaaaaaaaaaa";'),
      [],
    );
    assert.deepStrictEqual(
      scanEntropy('const num = 12345678901234567890;'),
      [],
    );
  });
});
