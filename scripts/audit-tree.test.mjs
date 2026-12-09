// Tests for the accepted-advisory handling in audit-tree.mjs. Self-contained,
// like cooldown-proof.test.mjs: node scripts/audit-tree.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ghsaOf, parseAccepted, partitionBlocking } from './audit-tree.mjs';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`FAIL: ${name}`);
    throw e;
  }
}

const entry = {
  advisory: 'GHSA-x8j4-g9rr-8j87',
  package: 'react-router',
  issue: 395,
  until: '2027-03-08',
  reason: 'Client-rendered only; a crafted link freezes one tab.',
};
const row = (id, pkg = 'react-router', severity = 'high') => ({
  title: id,
  severity,
  url: `https://github.com/advisories/${id}`,
  packages: new Set([pkg]),
});

test('ghsaOf reads the id from an advisory URL', () => {
  assert.equal(ghsaOf('https://github.com/advisories/GHSA-x8j4-g9rr-8j87'), 'GHSA-x8j4-g9rr-8j87');
  assert.equal(ghsaOf(undefined), null);
  assert.equal(ghsaOf('https://example.org/'), null);
});

test('parseAccepted accepts a well-formed list', () => {
  assert.deepEqual(parseAccepted({ accepted: [entry] }), [entry]);
  assert.deepEqual(parseAccepted({ accepted: [] }), []);
});

test('parseAccepted rejects malformed entries', () => {
  const bad = [
    null,
    {},
    { accepted: {} },
    { accepted: [{ ...entry, advisory: 'CVE-2026-1' }] },
    { accepted: [{ ...entry, package: '' }] },
    { accepted: [{ ...entry, reason: 'short' }] },
    { accepted: [{ ...entry, issue: '395' }] },
    { accepted: [{ ...entry, until: '8 March 2027' }] },
    { accepted: [{ ...entry, until: '2027-13-45' }] },
    { accepted: [entry, entry] },
  ];
  for (const json of bad) assert.throws(() => parseAccepted(json), undefined, JSON.stringify(json));
});

test('an unexpired entry accepts its advisory, others still block', () => {
  const other = row('GHSA-ghv9-86vm-4v8m', 'cross-spawn', 'critical');
  const { acceptedRows, stillBlocking } = partitionBlocking([row(entry.advisory), other], [entry], '2026-12-08');
  assert.deepEqual(acceptedRows.map((a) => a.title), [entry.advisory]);
  assert.deepEqual(stillBlocking.map((a) => a.title), ['GHSA-ghv9-86vm-4v8m']);
});

test('the until day itself is still accepted; the day after blocks, marked expired', () => {
  assert.equal(partitionBlocking([row(entry.advisory)], [entry], '2027-03-08').stillBlocking.length, 0);
  const { stillBlocking } = partitionBlocking([row(entry.advisory)], [entry], '2027-03-09');
  assert.equal(stillBlocking.length, 1);
  assert.equal(stillBlocking[0].expired, entry);
});

test('an entry for another package does not accept the advisory', () => {
  const { stillBlocking } = partitionBlocking([row(entry.advisory, 'react-router-dom')], [entry], '2026-12-08');
  assert.equal(stillBlocking.length, 1);
});

test("the repository's own audit-accepted.json parses", () => {
  parseAccepted(JSON.parse(readFileSync(new URL('../audit-accepted.json', import.meta.url), 'utf8')));
});

console.log(`PASS: ${passed} tests`);
