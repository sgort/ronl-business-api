// Audits the checked-out tree against the npm advisory database and prints a
// summary grouped by ADVISORY, not by package.
//
// Why grouped: `npm audit` reports one entry per affected package, so a single
// advisory on a widely-depended-on package looks like dozens of findings. On
// 2026-09-24 this repository's 28 "moderate" entries were three advisories —
// @tiptap/core, reached through 24 @tiptap/extension-* packages, and qs twice.
// A number that overstates the problem by an order of magnitude gets ignored,
// which is the failure mode a daily audit exists to avoid.
//
// Reads the lockfile only (`--package-lock-only`), so it needs no install, and
// audits production dependencies (`--omit=dev`) for the pass/fail verdict:
// a dev-only advisory is not shipped. Dev findings are still printed.
//
// Accepted advisories (#516): a production high or critical advisory listed in
// audit-accepted.json, in the tree being audited, is printed under its own
// heading and does not fail the audit until the entry's `until` date has
// passed. The file is read from the checked-out branch, so an acceptance
// counts on `main` only once it has been promoted there. Every entry must
// carry a reason and an issue, and repeats a row of the accepted-risk register
// in SECURITY-PIPELINE.md. A missing file accepts nothing; a malformed one
// means the audit could not run (exit 2).
//
// Usage: node scripts/audit-tree.mjs <label>
// Exit: 0 when no production high/critical advisory, 1 when there is one,
// 2 when the audit itself could not run — which must not read as "clean".
//
// The workflow copies this file out of the tree before checking out each
// branch, so it must stay self-contained: no imports from ./ siblings.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const ACCEPTED_FILE = 'audit-accepted.json';

const GHSA = /^GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates the parsed audit-accepted.json and returns its entries. Throws an
 * Error naming the first problem: a malformed list must not accept anything.
 */
export function parseAccepted(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.accepted)) {
    throw new Error(`${ACCEPTED_FILE}: expected an object with an "accepted" array`);
  }
  const seen = new Set();
  return json.accepted.map((e, i) => {
    const where = `${ACCEPTED_FILE}: accepted[${i}]`;
    if (!e || typeof e !== 'object') throw new Error(`${where} is not an object`);
    if (typeof e.advisory !== 'string' || !GHSA.test(e.advisory)) {
      throw new Error(`${where}.advisory must be a GHSA id`);
    }
    if (seen.has(e.advisory)) throw new Error(`${where}: ${e.advisory} is listed twice`);
    seen.add(e.advisory);
    if (typeof e.package !== 'string' || !e.package) throw new Error(`${where}.package is required`);
    if (typeof e.reason !== 'string' || e.reason.trim().length < 20) {
      throw new Error(`${where}.reason needs a sentence`);
    }
    if (!Number.isInteger(e.issue) || e.issue < 1) throw new Error(`${where}.issue must be an issue number`);
    if (typeof e.until !== 'string' || !DATE.test(e.until) || Number.isNaN(Date.parse(`${e.until}T00:00:00Z`))) {
      throw new Error(`${where}.until must be a date, YYYY-MM-DD`);
    }
    return { advisory: e.advisory, package: e.package, reason: e.reason, issue: e.issue, until: e.until };
  });
}

/** The GHSA id at the end of an advisory URL, or null. */
export function ghsaOf(url) {
  const m = /\/(GHSA-[\w-]+)\/?$/.exec(url ?? '');
  return m ? m[1] : null;
}

/**
 * Splits the blocking (production high/critical) advisories into those an
 * unexpired entry accepts and those still blocking. An entry is in force up to
 * and including its `until` day (UTC). `today` is YYYY-MM-DD.
 */
export function partitionBlocking(blocking, accepted, today) {
  const byId = new Map(accepted.map((e) => [e.advisory, e]));
  const acceptedRows = [];
  const stillBlocking = [];
  for (const a of blocking) {
    const entry = byId.get(ghsaOf(a.url));
    if (entry && today <= entry.until && a.packages.has(entry.package)) {
      acceptedRows.push({ ...a, entry });
    } else {
      stillBlocking.push(entry ? { ...a, expired: entry } : a);
    }
  }
  return { acceptedRows, stillBlocking };
}

// One row per advisory: its title, severity, and which packages carry it.
export function byAdvisory(report) {
  const advisories = new Map();
  for (const entry of Object.values(report.vulnerabilities ?? {})) {
    for (const via of entry.via ?? []) {
      if (typeof via === 'string') continue; // an indirect edge, not an advisory
      const key = via.url ?? via.title;
      const row = advisories.get(key) ?? { title: via.title, severity: via.severity, url: via.url, packages: new Set() };
      row.packages.add(via.name ?? entry.name);
      advisories.set(key, row);
    }
  }
  return [...advisories.values()];
}

function audit(omitDev) {
  const args = ['audit', '--package-lock-only', '--json'];
  if (omitDev) args.push('--omit=dev');
  let out;
  try {
    // npm exits non-zero when it finds anything, so the output is on stdout
    // either way; a real failure is a parse failure, handled below.
    out = execFileSync('npm', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });
  } catch (e) {
    out = e.stdout ?? '';
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

async function main() {
  const label = process.argv[2] ?? 'HEAD';

  let accepted = [];
  if (existsSync(ACCEPTED_FILE)) {
    try {
      accepted = parseAccepted(JSON.parse(readFileSync(ACCEPTED_FILE, 'utf8')));
    } catch (e) {
      console.error(`::error::${label}: ${e.message}`);
      process.exit(2);
    }
  }

  const prod = audit(true);
  const all = audit(false);
  if (!prod || !all) {
    console.error(`::error::${label}: npm audit produced no parsable report`);
    process.exit(2);
  }

  const prodAdvisories = byAdvisory(prod);
  const allAdvisories = byAdvisory(all);
  const devOnly = allAdvisories.filter((a) => !prodAdvisories.some((p) => p.title === a.title));
  const blocking = prodAdvisories.filter((a) => a.severity === 'high' || a.severity === 'critical');
  const today = new Date().toISOString().slice(0, 10);
  const { acceptedRows, stillBlocking } = partitionBlocking(blocking, accepted, today);
  const acceptedSet = new Set(acceptedRows.map((a) => a.url));
  const reported = new Set(prodAdvisories.map((a) => ghsaOf(a.url)));
  const unused = accepted.filter((e) => !reported.has(e.advisory));

  const order = { critical: 0, high: 1, moderate: 2, low: 3, info: 4 };
  const line = (a) => {
    let s = `- **${a.severity}** ${a.title}${a.url ? ` (${a.url})` : ''}\n  packages: ${[...a.packages].sort().join(', ')}`;
    if (a.entry) s += `\n  accepted until ${a.entry.until} (#${a.entry.issue}): ${a.entry.reason}`;
    if (a.expired) s += `\n  **acceptance expired** on ${a.expired.until} (#${a.expired.issue})`;
    return s;
  };
  const fmt = (rows) =>
    rows
      .sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9))
      .map(line)
      .join('\n');

  const listed = prodAdvisories.filter((a) => !acceptedSet.has(a.url)).map((a) => stillBlocking.find((b) => b.url === a.url) ?? a);

  const lines = [];
  lines.push(`### ${label}`);
  lines.push('');
  lines.push(
    `production: ${prodAdvisories.length} advisor${prodAdvisories.length === 1 ? 'y' : 'ies'} ` +
      `across ${Object.keys(prod.vulnerabilities ?? {}).length} package entries; ` +
      `accepted: ${acceptedRows.length}; dev-only: ${devOnly.length}`
  );
  lines.push('');
  if (listed.length) lines.push(fmt(listed));
  if (acceptedRows.length) {
    lines.push('');
    lines.push(`Accepted in \`${ACCEPTED_FILE}\` (they do not fail the audit until their date):`);
    lines.push('');
    lines.push(fmt(acceptedRows));
  }
  if (unused.length) {
    lines.push('');
    lines.push(
      `No longer reported, so their \`${ACCEPTED_FILE}\` entries can go: ` +
        unused.map((e) => `${e.advisory} (${e.package})`).join(', ')
    );
  }
  if (devOnly.length) {
    lines.push('');
    lines.push('<details><summary>dev-only advisories</summary>');
    lines.push('');
    lines.push(fmt(devOnly));
    lines.push('');
    lines.push('</details>');
  }
  if (!prodAdvisories.length && !devOnly.length) lines.push('No advisories.');

  const body = lines.join('\n');
  console.log(body);
  const { appendFileSync } = await import('node:fs');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + '\n\n');
  if (process.env.AUDIT_REPORT_FILE) appendFileSync(process.env.AUDIT_REPORT_FILE, body + '\n\n');

  if (stillBlocking.length) {
    console.error(`::error::${label}: ${stillBlocking.length} high or critical advisory in production dependencies`);
    process.exit(1);
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
