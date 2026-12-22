'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'uptime.yml'), 'utf8');
const start = workflow.indexOf('          set +e');
const end = workflow.indexOf('          probe "API"', start);
assert.ok(start >= 0 && end > start, 'La fonction de contrôle doit exister');
const probe = workflow.slice(start, end).split('\n').map(line => line.replace(/^ {10}/, '')).join('\n');
const hasBash = spawnSync('bash', ['--version']).status === 0;

const tests = [
  ['réponse HTML volumineuse', 'large', 'OK', 'ABSENT'],
  ['marqueur manquant avec HTTP 200', 'missing', 'KO', 'contenu inattendu'],
  ['HTTP 503', 'status', 'KO', 'HTTP 503'],
  ['transfert partiel malgré HTTP 200', 'transfer', 'KO', 'transfert interrompu (curl 18)'],
  ['nouvel essai réussi après un échec', 'transient', 'OK', 'ABSENT'],
];

for (const [name, scenario, expected, reason] of tests) {
  test('surveillance : ' + name, { skip: !hasBash }, () => {
    const mock = [
      'sleep(){ :; }',
      'curl(){',
      '  case "$1" in *) :;; esac',
      '  case "$CASE" in',
      '    large) printf "<html>"; head -c 1000000 /dev/zero | tr "\\0" x; printf "\\n200";;',
      '    missing) printf "texte sans marqueur\\n200";;',
      '    status) printf "<html>\\n503";;',
      '    transfer) printf "<html>\\n200"; return 18;;',
      '    transient) n=$(cat "$COUNT"); n=$((n+1)); printf "%s" "$n" > "$COUNT"; if ((n==1)); then printf "<html>\\n503"; else printf "<html>\\n200"; fi;;',
      '  esac',
      '}',
      'COUNT=$(mktemp); printf "0" > "$COUNT"; trap \'rm -f "$COUNT"\' EXIT',
      'probe "fixture" "http://fixture.invalid" "<html"',
      'printf "FAILURES=%s\\n" "$failures"',
      'printf "ATTEMPTS=%s\\n" "$(cat "$COUNT")"',
    ].join('\n');
    const r = spawnSync('bash', ['-o', 'pipefail', '-c', probe + '\n' + mock], {
      env: { ...process.env, CASE: scenario }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp('^' + expected, 'm'));
    if (reason === 'ABSENT') assert.match(r.stdout, /^FAILURES=$/m);
    else assert.ok(r.stdout.includes(reason), r.stdout);
    if (scenario === 'transient') assert.match(r.stdout, /^ATTEMPTS=2$/m);
    assert.doesNotMatch(r.stderr, /Broken pipe/);
  });
}
