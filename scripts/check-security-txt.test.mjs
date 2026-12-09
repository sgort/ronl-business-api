// Tests for check-security-txt.mjs. Self-contained, like
// check-upstream-certs.test.mjs: node scripts/check-security-txt.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { evaluate, parse, report, sites, STATIC_DIR } from "./check-security-txt.mjs";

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

const now = new Date("2026-12-08T00:00:00Z");
const body = (expires = "2027-12-01T00:00:00.000Z") =>
  `Contact: mailto:info@open-regels.nl\nExpires: ${expires}\nCanonical: https://x.open-regels.nl/.well-known/security.txt\n`;

test("parse reads fields and skips a clearsign envelope", () => {
  const f = parse(`-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA512\n\n# c\nContact: a\r\nContact: b\nExpires: e\n-----BEGIN PGP SIGNATURE-----\n`);
  assert.deepEqual(f.contact, ["a", "b"]);
  assert.deepEqual(f.expires, ["e"]);
});

test("a current file, deployed, is ok", () => {
  const r = evaluate({ site: "x", repoText: body(), live: { text: body() } }, now);
  assert.equal(r.ok, true, r.problems.join("; "));
  assert.equal(r.days, 358);
});

test("an expired or nearly expired file fails", () => {
  for (const e of ["2026-03-21T11:00:00.000Z", "2027-01-10T00:00:00.000Z"]) {
    const r = evaluate({ site: "x", repoText: body(e), live: { text: body(e) } }, now);
    assert.equal(r.ok, false, e);
  }
});

test("Expires more than a year ahead fails", () => {
  const e = "2028-01-01T00:00:00.000Z";
  assert.equal(evaluate({ site: "x", repoText: body(e), live: { text: body(e) } }, now).ok, false);
});

test("missing fields and a bad date fail", () => {
  assert.equal(evaluate({ site: "x", repoText: "Expires: 2027-12-01T00:00:00Z\n", live: { text: "" } }, now).ok, false);
  assert.equal(evaluate({ site: "x", repoText: body("soon"), live: { text: body("soon") } }, now).ok, false);
});

test("a live copy that differs from the repository's fails", () => {
  const r = evaluate({ site: "x", repoText: body(), live: { text: body("2026-03-21T11:00:00.000Z") } }, now);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /deploy the repository copy/);
});

test("an unreachable site fails", () => {
  assert.equal(evaluate({ site: "x", repoText: body(), live: { error: "ENOTFOUND" } }, now).ok, false);
});

test("report has a row per site", () => {
  const r = evaluate({ site: "x", repoText: body(), live: { text: body() } }, now);
  assert.equal(report([r, r]).trim().split("\n").length, 4);
});

test("every repository copy passes the offline checks", () => {
  const today = new Date();
  const all = sites();
  assert.ok(all.includes("operaton") && all.includes("keycloak/acc"), all.join());
  for (const site of all) {
    const repoText = fs.readFileSync(path.join(STATIC_DIR, site, ".well-known", "security.txt"), "utf8");
    const r = evaluate({ site, repoText, live: { text: repoText } }, today);
    assert.equal(r.ok, true, `${site}: ${r.problems.join("; ")}`);
    assert.match(parse(repoText).canonical[0], /^https:\/\/[a-z0-9.-]+\.open-regels\.nl\/\.well-known\/security\.txt$/);
    assert.equal(parse(repoText).contact[0], "mailto:info@open-regels.nl");
  }
});

console.log(`PASS: ${passed} tests`);
