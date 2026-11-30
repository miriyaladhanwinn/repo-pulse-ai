import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scanFileContent, scanTaint } from '../security/taint-tracker.js';

describe('taint-tracker', () => {
  it('flags SQL injection via req.body into a db.query template literal', () => {
    const code = [
      'const q = req.body.q;',
      "db.query(`SELECT * FROM users WHERE name = '${q}'`);",
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].sink, 'db.query');
    assert.equal(findings[0].source, 'req.body');
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].cwe, 'CWE-89');
    assert.equal(findings[0].file, '');
  });

  it('flags command injection via exec with tainted input', () => {
    const code = [
      'const input = req.query.cmd;',
      'exec(input);',
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].sink, 'exec');
    assert.equal(findings[0].source, 'req.query');
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].cwe, 'CWE-78');
  });

  it('flags XSS via innerHTML with tainted data', () => {
    const code = [
      'const name = req.params.name;',
      'el.innerHTML = name;',
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].sink, 'innerHTML');
    assert.equal(findings[0].source, 'req.params');
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].cwe, 'CWE-79');
  });

  it('flags taint propagated through string concatenation into db.query', () => {
    const code = [
      'const q = req.query.q;',
      "const sql = 'SELECT * FROM t WHERE x = ' + q;",
      'db.query(sql);',
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 3);
    assert.equal(findings[0].sink, 'db.query');
    assert.equal(findings[0].source, 'req.query');
    assert.equal(findings[0].cwe, 'CWE-89');
  });

  it('flags taint from destructured req.query', () => {
    const code = [
      'const { q } = req.query;',
      "db.query(`SELECT * FROM t WHERE x = '${q}'`);",
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].source, 'req.query');
    assert.equal(findings[0].cwe, 'CWE-89');
  });

  it('flags taint from a function parameter named like user input', () => {
    const code = [
      'function handle(userInput) {',
      '  exec(userInput);',
      '}',
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].sink, 'exec');
    assert.equal(findings[0].source, 'userInput');
    assert.equal(findings[0].cwe, 'CWE-78');
  });

  it('flags eval with tainted code', () => {
    const code = [
      'const code = req.body.code;',
      'eval(code);',
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].sink, 'eval');
    assert.equal(findings[0].cwe, 'CWE-95');
  });

  it('flags SSRF via fetch with a tainted URL', () => {
    const code = [
      'const u = req.query.url;',
      'fetch(u);',
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].sink, 'fetch');
    assert.equal(findings[0].severity, 'medium');
    assert.equal(findings[0].cwe, 'CWE-918');
  });

  it('flags path traversal via fs.readFile with a tainted path', () => {
    const code = [
      'const p = req.params.file;',
      "fs.readFile(p, 'utf8', () => {});",
    ].join('\n');
    const findings = scanTaint(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].sink, 'fs.readFile');
    assert.equal(findings[0].severity, 'medium');
    assert.equal(findings[0].cwe, 'CWE-22');
  });

  it('does not flag a parameterized query, a hardcoded exec, or a constant innerHTML', () => {
    const code = [
      'const id = req.query.id;',
      "db.query('SELECT * FROM users WHERE id = ?', [id]);",
      "exec('ls -la');",
      "el.innerHTML = 'hello';",
    ].join('\n');
    const findings = scanTaint(code);
    assert.deepEqual(findings, []);
  });

  it('does not flag a value wrapped in encodeURIComponent', () => {
    const code = [
      'const q = req.query.q;',
      'const safe = encodeURIComponent(q);',
      "db.query(`SELECT * FROM t WHERE x = '${safe}'`);",
    ].join('\n');
    const findings = scanTaint(code);
    assert.deepEqual(findings, []);
  });

  it('does not flag clean code with no sources at all', () => {
    const code = [
      "const name = 'world';",
      'el.innerHTML = name;',
      "exec('ls -la');",
    ].join('\n');
    const findings = scanTaint(code);
    assert.deepEqual(findings, []);
  });

  it('scanFileContent records the file path on findings', () => {
    const code = [
      'const q = req.body.q;',
      "db.query(`SELECT * FROM users WHERE name = '${q}'`);",
    ].join('\n');
    const findings = scanFileContent('src/routes/users.ts', code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].file, 'src/routes/users.ts');
    assert.equal(findings[0].line, 2);
  });
});
