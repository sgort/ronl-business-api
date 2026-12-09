#!/usr/bin/env node
// Checks the platform VM's security.txt files (RFC 9116): each copy under
// deployment/vm/caddy/static/ (<dir>/.well-known/security.txt, where <dir> is
// the Caddyfile's `root` for that host) and the one its Canonical URL serves. Run daily by .github/workflows/security-txt.yml.
//
// Why it exists (#512): all seven files carried `Expires: 2026-03-21` and
// nothing noticed for eight months. By RFC 9116 an expired file is not valid,
// so the sites published no usable security contact. This fails MIN_DAYS
// before expiry, which leaves time to write new files and copy them to the VM
// (deployment/vm/caddy/README.md, "Add security.txt file").
//
// Per site it fails when:
// - the repository copy lacks Contact, Expires or Canonical, Expires is not a
//   date, or it is further than a year away (RFC 9116 §2.5.5 recommends less);
// - Expires, in the repository or live, is less than MIN_DAYS away;
// - the live file cannot be fetched, or its Expires differs from the
//   repository's: the VM still serves an older copy.
//
// Usage: node scripts/check-security-txt.mjs [site ...]
// Exit 0 when every file is fine, 1 when any is not.
// SECURITY_TXT_REPORT_FILE, when set, receives the Markdown report as well as
// stdout (and GITHUB_STEP_SUMMARY, when set).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STATIC_DIR = fileURLToPath(new URL("../deployment/vm/caddy/static/", import.meta.url));

/** Every security.txt under STATIC_DIR, as paths relative to it ("keycloak/acc"). */
export function sites(dir = STATIC_DIR) {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((p) => p.split(path.sep).join("/"))
    .filter((p) => p.endsWith(".well-known/security.txt"))
    .map((p) => p.slice(0, -"/.well-known/security.txt".length))
    .sort();
}

/** Fail when fewer days than this remain: time to renew and deploy. */
export const MIN_DAYS = 45;

/** RFC 9116 §2.5.5: Expires should be less than a year ahead. */
export const MAX_DAYS = 366;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The fields of a security.txt body, lower-cased names to arrays of values.
 * Comments, blank lines and an OpenPGP clearsign envelope are skipped.
 */
export function parse(text) {
  const fields = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("-----")) continue;
    const m = /^([A-Za-z-]+):\s*(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    (fields[key] ??= []).push(m[2].trim());
  }
  return fields;
}

/** Whole days from `now` until the ISO date `expires`, or NaN. */
export function daysUntil(expires, now) {
  const t = Date.parse(expires);
  return Number.isNaN(t) ? NaN : Math.floor((t - now.getTime()) / DAY_MS);
}

/**
 * Judge one site: its repository text and what the site served.
 * @param {{site: string, repoText: string, live: {text?: string, error?: string}}} input
 * @param {Date} now
 * @returns {{site: string, ok: boolean, expires?: string, days?: number, problems: string[]}}
 */
export function evaluate({ site, repoText, live }, now) {
  const problems = [];
  const repo = parse(repoText);
  for (const key of ["contact", "expires", "canonical"]) {
    if (!repo[key]?.length) problems.push(`repository copy has no ${key[0].toUpperCase()}${key.slice(1)}`);
  }
  if ((repo.expires?.length ?? 0) > 1) problems.push("repository copy has more than one Expires");
  const expires = repo.expires?.[0];
  const days = expires === undefined ? NaN : daysUntil(expires, now);
  if (expires !== undefined) {
    if (Number.isNaN(days)) problems.push(`Expires "${expires}" is not a date`);
    else if (days < MIN_DAYS) problems.push(`Expires ${expires} is ${days} days away (fewer than ${MIN_DAYS})`);
    else if (days > MAX_DAYS) problems.push(`Expires ${expires} is more than a year away`);
  }
  if (live.error) {
    problems.push(`live file could not be fetched: ${live.error}`);
  } else {
    const liveExpires = parse(live.text ?? "").expires?.[0];
    if (liveExpires !== expires) {
      problems.push(`live Expires is ${liveExpires ?? "missing"}, the repository's is ${expires}: deploy the repository copy`);
    }
  }
  return { site, ok: problems.length === 0, expires, days, problems };
}

/** The Markdown report for a list of evaluate() results. */
export function report(results) {
  const lines = ["| Site | Expires | Days left | Result |", "| --- | --- | --- | --- |"];
  for (const r of results) {
    lines.push(
      `| ${r.site} | ${r.expires ?? "—"} | ${Number.isNaN(r.days) || r.days === undefined ? "—" : r.days} | ${
        r.ok ? "ok" : r.problems.join("; ")
      } |`,
    );
  }
  return lines.join("\n") + "\n";
}

async function fetchLive(url, timeoutMs = 15000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { text: await res.text() };
  } catch (e) {
    return { error: e.cause?.code ?? e.name ?? String(e) };
  }
}

async function main(sites) {
  const now = new Date();
  const results = [];
  for (const site of sites) {
    const file = path.join(STATIC_DIR, site, ".well-known", "security.txt");
    const repoText = fs.readFileSync(file, "utf8");
    const canonical = parse(repoText).canonical?.[0];
    const live = canonical ? await fetchLive(canonical) : { error: "no Canonical URL to fetch" };
    results.push(evaluate({ site, repoText, live }, now));
  }
  const md = report(results);
  process.stdout.write(md);
  for (const file of [process.env.SECURITY_TXT_REPORT_FILE, process.env.GITHUB_STEP_SUMMARY]) {
    if (file) fs.appendFileSync(file, md);
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.length > 2 ? process.argv.slice(2) : sites());
}
