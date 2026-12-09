# Pipeline supply-chain posture

Policy: nothing downloaded or executed by a pipeline may float. No `latest`, no
empty versions — a hash, digest or verified checksum wherever one exists.
Enforced in-repo by `.github/zizmor.yml` and the `Supply-chain audit` workflow,
and kept current by Renovate under a 14-day cooldown.

Pattern and rationale: `ttl-editor`'s `docs/the-gate-has-teeth.md`. The
exceptions below are **re-derived for this repository**, not copied — RBA's
build shape differs, and the differences matter in both directions.

## Manual prerequisites

These are GitHub settings, not files. Without them parts of the policy are inert.

| Setting                         | Required state                                                                  | Why                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Renovate GitHub App             | installed, scoped to this repo                                                  | `renovate.json` is inert until it is                                                           |
| Dependabot **alerts**           | enabled                                                                         | `vulnerabilityAlerts` consumes this feed; without it the no-cooldown security lane never fires |
| Dependabot **security updates** | **disabled**                                                                    | it opens competing PRs that ignore the 14-day cooldown                                         |
| Merge methods                   | merge commits only                                                              | squash and rebase rewrite the SHAs a changelog entry names                                     |
| `acc` ruleset                   | PR + `audit` + `scan` + the four build checks + `deletion` + `non_fast_forward` | a workflow that runs but cannot block is advice, not a gate                                    |
| `main` ruleset                  | PR + `audit` + `scan` + `deletion` + `non_fast_forward`                         | `main` is promoted from `acc`; the branch that deploys production must not be the weaker one   |

The four build checks on `acc` are `build`, `Build and Deploy ACC Frontend`,
`Build and Deploy ACC PA Demo` and `Build and Deploy ACC Public Site`, added with
`scan` for [linked-data-explorer#119](https://github.com/sgort/linked-data-explorer/issues/119). Their workflows used to
path-filter the `pull_request` trigger, and a workflow its trigger filters out
reports no check, so a required one would block every unrelated pull request
forever. Each now filters in a `changes` job instead (#160): the build job is
skipped on an unrelated pull request, a skipped job counts as passed, and if
`changes` fails the build runs anyway. Required checks match by job name, so
renaming one of these jobs means updating the ruleset in the same change.

`main` stays on `audit` alone, deliberately, and that makes it the weaker branch
in this one respect: none of the production workflows has a `pull_request`
trigger, so their checks could never report on a promotion, and a promotion
carries commits that already passed every check on `acc`.

## Pinned

**47 `uses:` references across 16 workflows, all 47 digest-pinned.** Verified on
8 December 2026, when `security-txt.yml` added one `checkout` and one
`setup-node` (#512) — by `npm run check-supply-chain`, which
blocks the `audit` job, so this headline cannot drift from the workflows without
failing a merge.

| Dependency                          | Pin                                                 | Version           | Maintained by                                                                                 |
| ----------------------------------- | --------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------- |
| `actions/checkout` (×17)            | `3d3c42e5aac5ba805825da76410c181273ba90b1`          | v7.0.1            | Renovate                                                                                      |
| `actions/setup-node` (×15)          | `949feb2413d6458794dcd2491c4babbbce0c15c1`          | v7.1.0            | Renovate                                                                                      |
| `Azure/static-web-apps-deploy` (×9) | `4d27395796ac319302594769cfe812bd207490b1`          | v1                | **manual** — Renovate updates are disabled for it, see below                                  |
| `actions/upload-artifact` (×3)      | `cf430e030ddbb5b0abf93d22962f4752f3646cd9`          | v7.0.2            | Renovate                                                                                      |
| `azure/login` (×2)                  | `a641126d1b8aa4d1fa005f4f92df94a3a4c4c906`          | v3.1.0            | Renovate                                                                                      |
| `zizmorcore/zizmor-action`          | `a818f16177a5395fc11d3c73577caabaa7119391`          | v0.9.1            | Renovate                                                                                      |
| zizmor itself                       | `version: '1.29.0'` input, not `latest`             | 1.29.0            | Renovate — as the image `ghcr.io/zizmorcore/zizmor`, in the `github actions` group; see below |
| `renovate-config-validator`         | `npx --package renovate@44.50.3`                    | 44.50.3           | **manual** — an inline npx argument, not a manifest entry                                     |
| Semgrep itself                      | `pip install semgrep==1.176.1`                      | 1.176.1           | **manual** — a version inside a `run:` block, which no Renovate manager parses                |
| npm dependencies                    | `package-lock.json`, `sha512` integrity per package | lockfileVersion 3 | Renovate                                                                                      |

The zizmor pin is stronger than it looks. Since v0.8.0, `zizmor-action` installs
zizmor from the lock file it ships for the requested version
(`support/locks/zizmor-1.29.0.txt`), which pins every zizmor wheel for that
release by `sha256`, with `pip download --require-hashes`. pip picks the wheel for
the runner and refuses it unless its hash is listed: the same guarantee the
digest-pinned container (`ghcr.io/zizmorcore/zizmor:1.29.0@sha256:863026d5…`) gave
before v0.8.0. The lock files live in the action's repository, so the action's own
pin fixes them. Until November 2026 this section still described the container;
linked-data-explorer `c0065c8` and ttl-editor `69be5ac` made the same correction.

**Renovate maintains that input, although this table said `manual` until
15 September 2026.** Its `github-actions` manager does not parse action inputs in
general, but it maps `zizmor-action` to the Docker image
`ghcr.io/zizmorcore/zizmor` (`known-actions.ts` in Renovate), and the Dependency
Dashboard (#16) lists `ghcr.io/zizmorcore/zizmor 1.29.0` with 1.30.1 queued.
linked-data-explorer#139 and ttl-editor#144 corrected the same claim. That mapping
is only how Renovate notices a release: the action does not run the image. Two
things follow:

- **The image and the action must move together.** `zizmor-action` runs only the
  zizmor versions it ships a lock file for: 1.32.0 is in v0.8.1's `support/locks/`
  and not in v0.8.0's (before v0.8.0 its digest table played that part, and 1.30.1
  needed v0.6.4).
  In general the `github actions` group, which collects minor, patch and digest
  updates for every `github-actions` dependency, brings both in one pull request.
  Not always: each clears the 14-day cooldown on its own clock, and zizmor
  publishes before the action release that adds it, so a group branch can briefly
  hold the image update alone and fail `audit` at "Run zizmor". Do not merge it in
  that state. A major zizmor release waits for dashboard approval separately, and
  then the action bump has to merge first.
- **This row is still kept current by hand.** `check-supply-chain` reads `uses:`
  lines and skips prose rows like this one, so nothing fails when it goes stale —
  which is how it came to say `manual` with an update queued. Before recording
  that Renovate cannot see something, read the dashboard's detected dependencies.

## Where this repo is _stronger_ than the ttl-editor pattern

**The deployed artifact is built by our own pipeline, not inside the vendor
container.** All six Static Web Apps **deploy** steps set `skip_app_build: true` and point
`app_location` at an already-built `dist/`. (The other three SWA references are
`action: 'close'` steps, which tear down a preview environment and build nothing.) The build runs earlier in the same
job, on pinned `actions/setup-node`, installing via `npm ci` against
`package-lock.json`.

So the `sha512` integrity row above covers **what is shipped**, not merely what
is tested. In `ttl-editor` the opposite holds: Oryx builds inside the floating
container there, so its lockfile integrity covers only the test run. The
difference is `skip_app_build`, and it is worth preserving deliberately.

## Dependency audit, daily

Every gate above runs on a commit. A new advisory lands against code that has
not changed, so a pipeline that only reacts to commits never sees it — and
Dependabot alerts watch the default branch, `acc`, not the `main` that
production deploys from. ICTU recommendation 10, tracked in [linked-data-explorer#119](https://github.com/sgort/linked-data-explorer/issues/119).

`.github/workflows/dependency-audit.yml` runs at 05:17 UTC daily, and on
demand. It audits **both `acc` and `main`**, reading each branch's lockfile
with `npm audit --package-lock-only`, so it installs nothing.

|                           |                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Job / check context       | `dependency-audit` — deliberately not `audit`, which is zizmor's required check in every one of these repositories |
| Fails on                  | a **high or critical** advisory in **production** dependencies                                                     |
| Reports but does not fail | moderate and low advisories, and everything dev-only                                                               |
| Where it reports          | the run's step summary, and one tracking issue it opens, updates and closes                                        |
| Node                      | an exact literal, not `.nvmrc` — it audits a branch that need not carry one                                        |

**It counts advisories, not packages.** `npm audit` reports one entry per
affected package, so one advisory on a widely-used package looks like dozens of
findings: on 24 September 2026 linked-data-explorer's 28 "moderate" entries were
three advisories, 24 of them the same `@tiptap/core` reached through its
extensions. `scripts/audit-tree.mjs` groups by advisory before reporting.
A number that overstates the problem gets ignored, which is the failure mode a
daily audit exists to avoid.

**A run that cannot audit exits 2, and is treated like a finding.** A tool that
fails to run must not report a clean tree — the same rule `--no-suppress-errors`
enforces for Semgrep.

**An accepted advisory is reported but does not fail it, until a date.** A
production high or critical advisory with no fix the cooldown allows, whose
exposure has been assessed, goes in `audit-accepted.json`: its GHSA id, the
package, a reason, the issue that tracks the fix and an `until` date. The run
lists it under its own heading with that reason, and fails on it again the day
after `until`. Each entry repeats a row of [the accepted-risk
register](#semgrep-findings-we-accept-and-why), which stays the record. The file
is read from the branch being audited, so an acceptance counts on `main` only
once it has been promoted. A malformed file is "could not run" (exit 2), and an
entry whose advisory is no longer reported is named so it can be removed.
`scripts/audit-tree.test.mjs` runs before the audit. First used for the
`react-router` ReDoS on 8 December 2026 (#516).

**What it will report here on its first runs:** one production high,
`adm-zip` 0.6.0, reached only through the unused `keycloak-connect` (#204).
`adm-zip` 0.6.1 clears the 14-day cooldown on 25 September, so the next
lock-file maintenance closes it and the issue closes itself.

## Dependency review, quarterly

An abandoned package raises no advisory and opens no Renovate pull request, so
neither the daily audit nor Renovate notices one. ICTU recommendation 11; the
criteria, shared by the three repositories, are in linked-data-explorer's
[`docs/dependency-criteria.md`](https://github.com/sgort/linked-data-explorer/blob/acc/docs/dependency-criteria.md) (sgort/linked-data-explorer#250).

`.github/workflows/dependency-review.yml` runs at 06:23 UTC on the second day of
each quarter, and on demand. `scripts/dependency-review.mjs` (the same file in
all three) reads every direct dependency from `package-lock.json`, and asks the
npm registry and the GitHub API for its last release, deprecation, maintainers,
licence and whether its repository is archived. It installs nothing.

|                     |                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------- |
| Job / check context | `dependency-review` — not `audit`, for the same reason as the daily audit          |
| Fails on            | nothing: a finding is for a person, and the run stays green                        |
| Where it reports    | the run's step summary, and one issue per quarter that records the outcomes        |
| Re-run in a quarter | adds the fresh evidence as a comment; the issue body, with its outcomes, stays put |
| Node                | an exact literal, like the daily audit                                             |

### New dependencies: the register gate

The same criteria are applied when a dependency is added, and there they block.
Every new **direct** dependency, per manifest, needs an entry in
[`dependency-register.json`](dependency-register.json) in the same pull request:
a verdict and a reason for each of the six criteria, the version assessed, and
an outcome. Until November 2026 the `lockfile-review` comment offered a
checklist instead, and nothing made the boxes matter: `stylelint` arrived in
#376 with not one ticked, and `@axe-core/playwright` arrived in the frontend in
#413 with no checklist at all, because the old rule skipped any package already
direct in another workspace (`packages/public-site` has had it since 6 August
2026). "New" now means new to that manifest, so each of the two has its own
entry. The three were assessed after the fact on 28 November 2026; the one
open question they left, `svg-tags` (through `stylelint`) with no licence
recorded, is #499.

`scripts/dependency-gate.mjs` (the same file in all three repositories) runs in
the required `lockfile-review` job and fails the pull request when an entry is
missing, malformed, or contradicts the evidence it gathers itself from the npm
registry, the GitHub API and the lockfile: an entry may not claim a criterion
holds that the evidence says does not, every unmet criterion and `needed` need
a sentence, the assessed major must match the locked one, and a cited issue
must be open. The same step fails a package version younger than the 14-day
cooldown (`minReleaseAgeDays` in `lockfile-review.json`), whatever wrote the
lockfile. The rules are in linked-data-explorer's
[`docs/dependency-criteria.md`](https://github.com/sgort/linked-data-explorer/blob/acc/docs/dependency-criteria.md#adding-a-dependency-r1).

There is no label a person can set and no bypass. A person's urgent fix goes
through a committed override with an open issue (an issue, not a pull request):
`"status": "override"` for a dependency still to assess, a `cooldownOverrides`
entry for a version too young. Renovate's security pull requests pass
automatically: the author is `renovate[bot]`, the `security` label is on the
pull request, and the GitHub API's history of the pull request shows
`renovate[bot]` adding it. The gate asks the API when it runs and, because
Renovate labels a pull request a second or so after opening it, waits up to 60
seconds for Renovate's labels. The workflow deliberately does not run on
`labeled`: a pull request opened with labels would start two runs on one
commit (in linked-data-explorer, where the second cancels the first, the
cancelled required check blocked the merge). The gate logs each young version
in a _Cooldown exceptions_ section of the comment and job summary. The
quarterly review lists open overrides, replacements and the previous quarter's
security exceptions until they are dealt with.

Two limits are known: the job runs the pull request's own copy of the gate, and
the rulesets require no approvals, so a pull request can weaken the gate by
editing it; and a lockfile entry hand-marked `"inBundle": true` skips the
origin, integrity and cooldown checks. Both show in the diff.

The evidence check runs only when `package-lock.json` changes. A pull request
that edits `dependency-register.json` alone gets the structural check
(`--check-register`: every entry is well-formed), not the comparison with the
npm registry, the GitHub API and the lockfile. This is intended: the gate
judges an entry when its dependency is new to a manifest, and that pull request
always moves the lockfile. An entry rewritten later, for a dependency already
there, rests on the reviewer reading the diff, and the quarterly review measures
every direct dependency against the criteria again.

## Upstream certificates, daily

An upstream this API depends on but does not host can break without a commit
anywhere. On 13 November 2026 the BRP mock's reverse proxy served a certificate
for another host; every handshake failed with `ERR_TLS_CERT_ALTNAME_INVALID`,
the citizen timeline went blank on ACC and PROD, and nothing reported it (#446).

`.github/workflows/upstream-certs.yml` runs at 05:41 UTC daily, and on demand.
`scripts/check-upstream-certs.mjs` opens a TLS connection to each host in its
`HOSTS` list and reads the certificate. It sends no request.

|                     |                                                                                  |
| ------------------- | -------------------------------------------------------------------------------- |
| Job / check context | `upstream-certs` — not `audit`, for the same reason as the daily audit           |
| Fails on            | a certificate that does not validate for its hostname, or expires within 14 days |
| Where it reports    | the run's step summary, and one tracking issue it opens, updates and closes      |
| Hosts               | `brp-api-mock.open-regels.nl`; add any other upstream served from outside Azure  |
| Node                | an exact literal, like the daily audit                                           |

## security.txt, daily

The platform VM's `security.txt` files (RFC 9116) are in
`deployment/vm/caddy/static/`, one per site the VM serves. All seven of them
expired on 21 March 2026, and nothing noticed until 29 November (#512): by RFC
9116 an expired file is not valid, so for eight months the sites published no
usable security contact. Since #512 they name the role address
`info@open-regels.nl` and are not signed.

`.github/workflows/security-txt.yml` runs at 05:53 UTC daily, and on demand.
`scripts/check-security-txt.mjs` reads every copy in the repository and fetches
the one at its `Canonical` URL.

|                     |                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Job / check context | `security-txt` — not `audit`, for the same reason as the daily audit                                                   |
| Fails on            | a missing Contact, Expires or Canonical; Expires within 45 days or over a year ahead; a live copy that differs or 404s |
| Where it reports    | the run's step summary, and one tracking issue it opens, updates and closes                                            |
| Sites               | every `<dir>/.well-known/security.txt` under `deployment/vm/caddy/static/`                                             |
| Node                | an exact literal, like the daily audit                                                                                 |

## Semgrep findings we accept, and why

Semgrep has two places to record a decision, and only one of them is in git.

- **Code findings** that are false positives are suppressed inline: a comment
  with the reason, then `// nosemgrep: <full rule id>` above the line. The
  reason is reviewed in the pull request and holds for every Semgrep project
  that scans the repository.
- **Supply Chain findings** have no inline mechanism. They are triaged in the
  Semgrep UI with a comment, and the platform's API does not return that
  comment (iou-architectuur#132). **This table is the record**: each row is the
  reason, and the comment in the UI repeats it. A finding marked ignored in the
  UI without a row here is a gap.

Last triaged on 17 November 2026, from the exports of `acc` at `2e21d4a`. The
three rows dated 30 September were accepted in the UI then; their comments
cannot be read back, so the reasons below were re-derived from the code on 17
November and checked against it, and the UI comments now repeat them.

| Package (version)                | Advisory                                                                                 | Semgrep finding IDs                             | Decision                              | Reason                                                                                                                                                                                                                                                                                                                        | Revisit when                                                                           |
| -------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `react-router` 6.x               | unsafe reflection in SSR `deserializeErrors`                                             | acc 964887364, main 965053595                   | accepted, 30 Sep 2026                 | All four apps are client-rendered: no server rendering or hydration data anywhere, so the vulnerable path is never reached. The fix is in 7.18, a major upgrade (#395). Also Dependabot #126.                                                                                                                                 | React Router 7 lands (#395, Phase 3)                                                   |
| `react-router` 6.x               | open redirect via backslash in `<Link>`                                                  | acc 964887362, main 965053593                   | accepted, 30 Sep 2026                 | Every `<Link>` and `navigate()` target is a route constant, a board from our own list (the stored post-login redirect), or `/<tenant>` for a tenant id found in our registry; none passes user input through. Fix is in 7.18 (#395). Also Dependabot #128.                                                                    | React Router 7 lands (#395, Phase 3)                                                   |
| `react-router` 6.30.6            | ReDoS in `matchPath` / `matchRoutes` trailing-slash handling (High, GHSA-x8j4-g9rr-8j87) | not yet in a Semgrep export                     | accepted until 8 Mar 2027, 8 Dec 2026 | All four apps are client-rendered, so route matching runs only in the visitor's own browser, on the URL that visitor opened: a crafted link can freeze that one tab, and no server matches routes. No 6.x fix; it needs 7.18.3 (#395). Listed in `audit-accepted.json`, so the daily audit reports it without failing (#516). | React Router 7 lands (#395), or 8 March 2027, when the audit fails on it again         |
| `react-router` 6.30.6            | open redirect via a tab character in `redirect()` paths (GHSA-7m2v-44vx-v55w)            | not yet in a Semgrep export                     | accepted, 8 Dec 2026                  | No app calls `redirect()`: none uses a data router (`createBrowserRouter`) or loaders and actions, where it is used. Navigation targets are as in the row two above. Moderate, so the daily audit reports it without failing. Fix is in 7.18.3 (#395).                                                                        | React Router 7 lands (#395)                                                            |
| `postcss-selector-parser` 6.0.10 | quadratic flat-selector parsing                                                          | acc 1006253194, main 1010302896                 | accepted, 30 Sep 2026                 | Build time only, parsing our own CSS. `@tailwindcss/typography` 0.5.20, the latest, pins exactly 6.0.10, so no update can move it. Dependabot #251 dismissed with the same reason on 17 Nov 2026.                                                                                                                             | `@tailwindcss/typography` drops the exact pin                                          |
| `minimatch` 10.2.6               | globparts amplification (DoS)                                                            | acc 1055948512                                  | accepted, 17 Nov 2026                 | Development only: `typescript-eslint` 8 requires `^10.2.2`, and the fix is only in 11.0.1. It matches our own lint configuration's globs. Dependabot #262 dismissed with the same reason.                                                                                                                                     | `typescript-eslint` allows minimatch 11                                                |
| `minimatch` 9.0.3                | globparts amplification (DoS); ReDoS ×2 and globstar backtracking (High)                 | acc 1055948513, 964887742, 964887743, 964887744 | accepted until Phase 3, 17 Nov 2026   | Development only, through `@typescript-eslint` 6 in the frontend workspaces; matches our own lint globs. Dependabot #5 (ReDoS, same package) stays open as the reminder.                                                                                                                                                      | The typescript-eslint 8 / ESLint 10 move (#363, Phase 3)                               |
| `playwright-core` 1.65.1         | Brotli decoder out-of-bounds write (CVE-2026-111497; Semgrep GHSA-cust-0000-0034)        | acc 1063438103                                  | false positive, 17 Nov 2026           | The npm package carries no Brotli C code: it runs on the host's Node, pinned in `.nvmrc` to 24.22.3, on the 24.22 line whose 24.22.1 release (October 2026) fixes this CVE. Used only by the e2e suite, whose browsers load our own local and ACC sites.                                                                      | `.nvmrc` moves to a Node line without the fix, or Playwright starts bundling a runtime |

Not in the table, because they are fixed rather than accepted: the seven `hono`
and `@hono/node-server` findings and the `fast-xml-parser` one, cleared by #469
(Semgrep marked them fixed on the scan of `acc` at `4df16af`).

## Exceptions

### `mcr.microsoft.com/appsvc/staticappsclient:stable` — cannot be pinned

`Azure/static-web-apps-deploy` is a three-line wrapper whose `action.yml`
declares `runs: using: docker, image: "Dockerfile"`, and that Dockerfile is:

```dockerfile
FROM mcr.microsoft.com/appsvc/staticappsclient:stable
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["sh", "/entrypoint.sh"]
```

A floating tag, hardcoded inside a third-party action, unreachable from our side.

**Scope of the exposure, stated precisely.** Because `skip_app_build: true` is
set everywhere, this container does **not** build the production bundle — it
uploads and deploys one we built ourselves. It still receives the deploy token
and the built artifact, so a compromised image could alter what is published or
exfiltrate the token. That is serious, but narrower than the `ttl-editor` case,
where the same image is also the build toolchain.

**Reachable from our side:** no. **Would require:** Microsoft publishing
digest-pinned image references, or IOU forking the action. **Accepted risk,**
reviewed when this document is next revised.

### `Azure/static-web-apps-deploy@v1` — ambiguous ref, and Renovate would revert it

`v1` exists as **both** a tag (`1a947af9992250f3bc2e68ad0754c0b0c11566c9`,
2021-03-03) and a branch head (`4d27395796ac319302594769cfe812bd207490b1`,
2024-09-11), 3.5 years apart. Resolution of ambiguous refs is undocumented, so
the pinned digest was taken from evidence rather than inference: the executed
surface — `action.yml`'s `runs` block, the Dockerfile and `entrypoint.sh` — is
byte-identical at both commits, GitHub's own API resolves `v1` to the branch, and
the branch declares a strict superset of inputs.

Renovate's `github-tags` datasource resolves `v1` to the **tag**, so it would
open a routine-looking digest update reverting **all nine** references to
2021 code. `minimumReleaseAge` gives no protection — the target commit is years
old. Updates for this dependency are therefore disabled in `renovate.json`, with
the reasoning recorded inline there too.

### ~~`node-version` floats — and three sources disagree~~ — closed 2026-09-12

**No longer an exception.** Kept here rather than deleted, because what it got
wrong is worth more than what it got right.

It read: eight of the nine workflows request `node-version: '20'`, resolving to
whatever 20.x the runner downloads; `.nvmrc` says `22`; `engines.node` says
`>=20.13.0`; developers therefore work on a different major than the one
producing the deployed artifact.

**There was a fourth source, and it was the one that settled it.** Both App
Service plans run **`NODE|22-lts`**. So the workflows were not merely floating —
they were building the deployed backend on a major the host does not run. That
fact appears nowhere in the paragraph above, and it is what turned a
three-way stylistic disagreement into a one-sided answer.

Closed by [#36](https://github.com/sgort/ronl-business-api/issues/36): the eight
deploy workflows now read `node-version-file: .nvmrc`, `.nvmrc` carries an exact
`22.22.0` rather than a bare major — the same "may not float" rule the digests
above follow — and `engines.node` is `>=22`. Renovate's `node` manager parses
`.nvmrc`, so it stays maintained rather than hand-bumped.

`zizmor.yml` keeps its own literal `node-version` on Node 24, and that part was
right all along: `renovate@44.50.3` declares `engines.node ^24.11.0`, and npm
accepts a mismatch with an `EBADENGINE` **warning** rather than refusing — so the
validator had been running unsupported and green. That pin is load-bearing; do
not sweep it into the shared file. It was a bare `'24'` until
[#139](https://github.com/sgort/ronl-business-api/pull/139) made it an exact
`24.20.0` on 2026-09-14, closing the last floating Node version in CI under the
same rule as `.nvmrc`; Renovate's `node` manager keeps it current, behind the
14-day cooldown like every other dependency.

### The runner image — `ubuntu-24.04` pins a release, not an image

Every job ran on `ubuntu-latest` until
[linked-data-explorer#119](https://github.com/sgort/linked-data-explorer/issues/119),
a label GitHub moves to a new Ubuntu release on its own schedule. All thirteen
jobs now name `ubuntu-24.04`, so a change of OS release arrives as a diff in
this repository rather than silently under every job at once. ICTU
recommendation 2.

That pins the **release**, not the image. GitHub rebuilds `ubuntu-24.04` about
weekly, and a hosted runner cannot be pinned to a digest. What the jobs depend
on is pinned separately — Node through `.nvmrc`, actions by digest, npm packages
by the lockfile — so the weekly rebuild changes the environment around the
build, not its inputs. Renovate's `github-actions` manager documents reading a
versioned `runs-on` label as a `github-runner` dependency; confirm it is listed
on the Dependency Dashboard before relying on that.

**Reachable from our side:** the release, yes, and done; the image, no.
**Accepted risk** for the image, reviewed when this document is next revised.

### The App Service runtime — `NODE|<major>-lts` pins a major, and that is all Azure offers

This repository's two App Services ran `NODE|22-lts` until the move to Node 24
on 27 November 2026 (below). Linked Data Explorer's two run `NODE|24-lts`, since
its Node 24 move in sgort/linked-data-explorer#80 -- read from Azure with
`az webapp config show --query linuxFxVersion` on 27 September 2026, after this
sentence had claimed all four were `NODE|22-lts` (iou-architectuur#105). ICTU
recommendation 2 asks for a pin at the highest precision the platform allows.
Here the platform allows very little: `az webapp list-runtimes --os linux`
returns, for Node, exactly

```
NODE|22-lts   NODE|24-lts   NODE|26
```

Major-level only. There is no `NODE|24.22.3`, no digest, and no setting that
takes one. **So the answer to "pin exactly" is that it cannot be done, and this
paragraph is the record of why** — the resolution linked-data-explorer#119 asks
for when the platform will not cooperate.

What remains reachable is the thing that actually bites: keeping the App
Service's major in step with the `.nvmrc` the deployed code was built on. They
can disagree, and the failure is quiet — the build runs on one major and the
host runs the artifact on another, which is the mismatch #36 closed for the
workflows and this document's `node-version` section describes. It was live in
the other repository too: linked-data-explorer#80 bumped `.nvmrc` from 22 to 24
and was held open because merging it alone would have built on 24 and run on 22.

**Where things stand, 8 December 2026.** Both tiers build on Node 24 and run on
`NODE|24-lts` (read with `az webapp config show --query linuxFxVersion` on
8 December 2026). `.nvmrc` names Node 24 so that npm enforces the `.npmrc`
cooldown (see "The package-manager cooldown" below); Renovate keeps its patch
level current.

The move took the order below. ACC was switched to `NODE|24-lts` before
#501 bumped `.nvmrc` from 22 to 24 in `acc` (28 November 2026); PROD kept
running the Node-22-built code from `main` on `NODE|22-lts` until it was
switched ahead of the promotion #510 (28 November 2026), which brought the
Node 24 build to `main`. Each tier had a short window between its switch and
that merge in which a deploy could put code built on 22 on a host running 24.
That was **accepted**: the production backend tree has no native addon, so
nothing is compiled against Node 22's ABI, and linked-data-explorer moved in the
same order. The dangerous direction — built on 24, running on 22 — cannot happen
in this order.

**The ordering is therefore part of the pin.** A Node major bump changes two
things in two places, and on each tier the App Service must move first:

1. switch the tier's App Service to the new `NODE|<major>-lts`,
2. then merge what deploys the `.nvmrc` bump to that tier — the pull request
   into `acc` for ACC, the promotion pull request for PROD.

No pull-request check runs against an App Service, so nothing enforces this. It
is a written rule, and it is written here because this is the file that is read
before a promotion.

**Reachable from our side:** the major, yes; an exact version, no — Azure does
not offer one. **Accepted**, with the ordering rule above as the compensating
control.

### Container images — pinned by digest where this repository applies them

The local development stack in `docker-compose.yml` pins all six of its images
by tag **and** digest, and Renovate maintains them: `docker:pinDigests` is in
`renovate.json`'s `extends`, beside `helpers:pinGitHubActionDigests`. The same
rule that file already states for actions applies here — pinning without
automated updates decays into an unpatched tree, which is worse than floating.

Two of the five images there at the time were `:latest` before, and they are the reason this mattered
more than it looked. **A floating tag is invisible to Renovate**: it has no
version to compare, so `alpine:latest` and `operaton/operaton:latest` were the
only images in the tree that nothing was watching at all. The other three were
already tracked by version and merely unpinned by digest. The sixth,
`curlimages/curl`, came later (#415) and was pinned from the start.

The digests recorded are the **index** digests, not per-platform ones, so the
pin stays correct on an amd64 and an arm64 workstation alike.

**The compose files under `deployment/vm/` are applied by hand on the VMs**, not
by any workflow, and that is #196: it brings the ACC and PROD VM deployment under
action control. Nothing here can read which image a VM actually runs, so a pin in
these files records what the VM _should_ run, not what it does. Two of them are
pinned by tag and digest anyway, each for a reason that outweighs that:

- `deployment/vm/operaton/prod/docker-compose.yml` — `operaton/operaton:1.0.0`,
  the digest the VM had pulled (#427).
- `deployment/vm/caddy/docker-compose.yml` — `caddy:2.11.9-alpine`, the same tag
  and digest as the #415 test harness (`deployment/vm/operaton/test`), so the
  engine-rest allowlist is proven on the version the VM runs. Both moved from
  2.10.2 to 2.11.9 on 14 November 2026, after the harness passed on 2.11.9 with
  the engine's CORS off and on (#433).

Renovate's compose manager reads these files too, so both get update proposals
like the local stack's images. A VM picks a new version up only when someone
pulls on it.

### The package-manager cooldown — `.npmrc`, and where it does not reach

Renovate's `minimumReleaseAge` covers only the updates Renovate proposes.
Lock-file maintenance hands the refresh to npm, which is where the transitive
tree moves. Since [linked-data-explorer#119](https://github.com/sgort/linked-data-explorer/issues/119),
the root `.npmrc` sets `min-release-age=14`, so npm itself will not resolve a
version younger than 14 days. ICTU recommendation 6.

npm enforces the key from 11.10.0 (npm/cli changelog, 11.10.0, 11 February
2026). Older npm reads it and ignores it without a warning. Until the move to
Node 24 this repository ran Node 22.23.4, which bundles npm 10.9.9, so on a
workstation the setting did nothing. The repository moved to Node 24 then:
`.nvmrc` names 24.22.3 (npm 11.19.1), and `engines` requires
`"node": ">=24.22.1"` and `"npm": ">=11.10.0"`.

Where it applies now:

- **`npm install` and `npm update` on a workstation.** `scripts/check-deps.sh`
  fails below npm 11.10 at every dev-server start and push, and names `nvm use`.
  On the pinned toolchain it passes; it fires only when another Node is active.
- **Renovate's update pull requests and lock-file maintenance.** Renovate
  passes no `--before` when `.npmrc` sets `min-release-age` and lets npm enforce
  it (Renovate 44.228.0, `lib/modules/manager/npm/post-update/npm.ts` L171-179).
  An earlier version of this section said Renovate takes the stricter of two
  cutoffs and retries without one on `ETARGET`. Neither happens here: the
  stricter-cutoff branch applies only to a `before=` key, and the retry needs
  the `--before` flag Renovate does not pass (`npm.ts` L333). Security updates
  pass no minimum release age to npm, by design (Renovate docs,
  `minimumReleaseAgePackageManager`). npm still applies `.npmrc` to them, so a
  fix younger than 14 days fails with `ETARGET` and Renovate does not retry;
  update that lockfile by hand with
  `npm install <package>@<version> --min-release-age=0` and say why in the pull
  request (checked 8 December 2026, sgort/linked-data-explorer#373).
- **Which npm Renovate runs.** The hosted app installs npm per job. It takes
  the constraint from `constraints.npm`, then `packageManager`, then the
  lockfile version, then `engines.npm` (`npm.ts` L122-131 with
  `lib/modules/manager/util.ts` `resolveToolConstraint` L119-131), and installs
  the newest stable match (`lib/util/exec/containerbase.ts` L385-387). This
  repository sets neither `constraints` nor `packageManager`, and lockfile v3
  gives no constraint, so `engines.npm` decides: npm 12.2.3 on 27 November 2026. That
  derivation is read from Renovate's source, not confirmed from a job log: the
  Mend log needs a sign-in we do not have here.
  That npm was itself 9.8 days old: installing the tool is outside
  `min-release-age`, the resolution it then performs is inside it. The
  `engines.npm` floor of 11.10.0 is the cooldown's, not a version to chase. A
  `packageManager` field or `constraints.npm` below it would turn the cooldown
  off for Renovate without a word.

**The proof.** `scripts/cooldown-proof.mjs` picks a version of a
frequently published package (`@types/node` first) younger than the cooldown
and asks npm to install it in a temporary directory with a copy of `.npmrc`.
It passes only if npm refuses, and the same command with `--min-release-age=0`
succeeds, so a network failure can never pass as a refusal. The daily
`dependency-audit.yml` runs it as the "Cooldown proof" step; a failure reaches
the same tracking issue as the audit. Measured on 27 November 2026: npm 10.9.9
did not refuse (`@types/node` 26.6.11, 1.8 days old, would have installed);
npm 12.2.2 refused with `ETARGET` "No matching version found … with a date
before …". Run it locally with `node scripts/cooldown-proof.mjs`.

The one place it does not reach:

- **`npm ci`** ignores it on purpose (npm/cli#9281) and installs the committed
  lockfile. Every deploy and every CI install uses `npm ci`. Accepted,
  because the lockfile changes only through a pull request into `acc`. The
  pull-request-time cover is the lockfile gate's cooldown check: every package
  version added or changed in the lockfile diff must be at least 14 days old,
  with Renovate's own security pull requests exempt (author `renovate[bot]`, and the
  `security` label added by `renovate[bot]`, as the pull request's history in
  the GitHub API shows) and any other urgent fix needing a committed override with
  an open issue. That check is `scripts/dependency-gate.mjs`, ported from
  linked-data-explorer (its PR #368); see
  [New dependencies: the register gate](#new-dependencies-the-register-gate).
- **The break-glass deploy scripts** used to install in `packages/backend/deploy/`,
  outside this file's reach and without a lockfile. They were retired on
  27 November 2026; see the closed exception below.

**Reachable from our side:** yes, closed by the move to Node 24 for the workstation
and Renovate; the daily proof runs from then on. `npm ci` stays the one written-down exception,
covered at pull-request time by the lockfile gate's cooldown check.

### ~~The backend is deployed outside CI, and its dependencies are unpinned~~ — closed 2026-11-27

**No longer an exception.** `deploy-backend-to-{acc,prod}.sh` were deleted on
27 November 2026. They were not meant to be run again: the backend reaches
acceptance and production only through `azure-backend-{acc,prod}.yml`, which
install from the root lockfile. Kept here, as written before the retirement,
because the history explains the workflows.

`azure-backend-{acc,prod}.yml` run build, lint, test, package a zip and call
`upload-artifact`. **Neither contains a deploy step.** They are build-and-test
gates; nothing consumes the artifact they produce.

The backend now reaches acceptance and production through
`azure-backend-{acc,prod}.yml`, which #35 added once a workflow-based App
Service deploy was made to work. `deploy-backend-to-{acc,prod}.sh`, run from a
developer machine, are what that replaced; they remain as the break-glass path.
This paragraph said they were how the backend "actually reaches" the tiers
until iou-architectuur#105.

**Both scripts are tracked and reviewable in git.** `.gitignore` carries a broad
`deploy-backend-to-*.sh` followed by an explicit `!` negation for each script that
belongs in the repository. The pattern exists so an ad-hoc local variant is not
committed by accident; it was never hiding the real ones. That matters for this
register's purpose - the deployed dependency tree is resolved by these scripts, so
their contents have to be readable by someone other than the person who runs them.

Until 29 August 2026 that was only half true. An untracked
`deploy-backend-to-acc-portable.sh` carried an archiver fallback the tracked script
lacked, and on a managed Windows laptop it was the one that actually ran - so the
script really performing acceptance deploys was the single one nobody could
review. It has now replaced `deploy-backend-to-acc.sh` outright. The merged script
prefers Info-ZIP's `zip` when it is present, leaving Ubuntu behaviour unchanged,
and falls back to the bsdtar that Windows bundles at `System32	ar.exe` when it is
not, because `zip` cannot be installed on a managed Windows laptop.

`deploy-backend-to-prod.sh` carries the identical archiver logic, so both scripts
run from either platform. It was Ubuntu-only until the same day, for no reason
other than that nobody had needed it from Windows yet - which would have been an
unwelcome discovery during a production release.

Both scripts now open with an Azure-session preflight. `az account show` is not
sufficient for this and was the original trap: it reads cached local state and
succeeds against a refresh token that expired days earlier, so the deploy failed
only after both builds, the production install and the zip. Only a real ARM call
proves the session works, so the preflight asks for the target App Service itself

- covering an expired session, the wrong subscription, and a missing app in one
  request, before the builds rather than after them.

What that means for this document's scope:

- **Nothing here covers the backend deploy path.** Pinning the workflows does not
  touch it, the `audit` gate never sees it, and the `acc` ruleset cannot gate it.
  The pinning work covers what CI runs, and CI does not deploy the backend.
- **The deployed dependency tree is unpinned.** The script runs
  `npm pkg delete dependencies.@ronl/shared` and then
  `npm install --production --omit=dev` inside `packages/backend/deploy/` — a
  directory with a `package.json` but **no lockfile**. Resolution happens against
  semver ranges, on a developer machine, leaving no CI record of what was
  installed. The CI workflows' "Prepare deployment package" step used to carry
  the same pattern; it now installs from the root lockfile in a staging copy,
  filtered to the backend workspace with production dependencies only.
- The scripts do carry real safety rails: they refuse to run off `acc`, refuse a
  dirty working tree, and resolve an archiver before building anything. The gap is
  structural, not carelessness.

This was the widest floating surface in the repository and, unlike the container
exception above, it was fixable from our side. The workflow path is now fixed:
[#35](https://github.com/sgort/ronl-business-api/issues/35) moved the deploy
into `azure-backend-{acc,prod}.yml`, which installs from the lockfile and so
closes [#34](https://github.com/sgort/ronl-business-api/issues/34) for anything
that ships through CI.

**The scripts are retired, and the exception with them.** It was kept narrowed
until then because nothing stopped someone running one; on 27 November 2026 they
were deleted, which is what this paragraph said would close it.

## What the audit cannot see

zizmor validates pin **format**, never pin **truth**. A wrong or hostile digest
carrying a plausible `# v7.0.1` comment passes zizmor, Prettier and review alike,
because nothing in that gate re-resolves the reference. Nor does zizmor check
that this document still matches the workflows.

Both of those gaps are now covered by `scripts/check-supply-chain.mjs` — see
[Keeping this register true](#keeping-this-register-true) below. What follows
here is what remains outside any check.

**How a deploy credential reaches CI is not checked either.** Nothing verifies
that a secret holds what its author meant. Piping a token straight out of the
Azure CLI stores a trailing newline —

```bash
az staticwebapp secrets list … --query properties.apiKey -o tsv | gh secret set <NAME>
```

— 120 bytes where the key is 119. Both halves are the documented way to do their
job; the composition is what goes wrong. It cost the public site's first
production deploy on 12 September 2026, and the failure named nothing: every
build step passed, then `An unknown exception has occurred` with a DeploymentId
printed first, so it read as an upload that began and failed rather than an
authentication that never happened.

A secret's value cannot be read back, so no check can confirm this after the
fact and none is proposed. `scripts/set-secret.sh` removes the trap at the point
of use instead: it reads the value from stdin, strips whitespace, refuses an
empty result, and reports the byte count it stored — the one piece of evidence
that survives.

```bash
az staticwebapp secrets list … -o tsv | bash scripts/set-secret.sh <NAME>
```

The value is never echoed, never passed as an argument, and never written to a
file. Issue #97.

**Production is not yet protected.** The `*-prod.yml` files are pinned by this
change, but GitHub Actions runs the workflow file _from the branch being pushed_.
Measured on `origin/main`, 29 August 2026: **4 workflows, 13 `uses:` references,
0 digest-pinned.** `main` will keep using those copies until `acc` is promoted.
Pinning the file is not the same as pinning the branch that runs it.

**An open authentication risk sits outside this register: #325.** The browser's
Keycloak access token can fetch that person's own stored Entra token, which
reaches eDOCS outside RBA's audit log. No pipeline gate can see a token-design
risk, so it is named here to keep it from being forgotten. On 14 November 2026
the owner chose option B, a backend-only path that takes the broker role out of
the browser token. That is still to be built; until it is, the exposure and its
limits are as #325 describes them.

## Keeping this register true

The Pinned table is the only part of this document a machine reads.
`scripts/check-supply-chain.mjs` runs in the `audit` job and compares it with
the workflows — digests, versions, the `(×N)` multiplicities, and the
`47 uses: references across 16 workflows` headline — then resolves every digest
against the GitHub API to confirm it is the version its comment claims. Run it
by hand with `npm run check-supply-chain`; `--offline` skips the API and checks
format and register agreement only.

**This repository is why the count half exists.** Between the v7 upgrades
(`2026.08.33`) and 29 August 2026 the table still listed superseded v4 digests
for `actions/checkout`, `actions/setup-node` and `actions/upload-artifact`: the
workflows had moved, the register had not, and every gate stayed green
throughout. A quieter drift came with it — `setup-node` had gone from ×8 to ×9
when the `renovate-config-validator` step was added, and the `renovate@44.50.3`
pin that step introduced was missing from the table entirely. A count is as easy
to falsify as a digest, and neither the audit nor review caught it. That
reconciliation was manual, prompted by a documentation review rather than by any
check here. It is no longer an assumption.

**Renovate does not maintain this table.** It rewrites workflow pins and their
version comments together, honestly and correctly, and never touches this file.
So an action-bump pull request leaves the register describing a policy the
workflows no longer follow — the same drift as above, arriving by the most
routine route there is.

**So: when a Renovate pull request bumps an action, update this table on that
pull request's branch, before merging it.** Not afterwards. The check runs on the
pull request, so a register fixed after the merge leaves the check red for that
pull request's entire life — and makes the step impossible to promote to
blocking, because no bump could ever show a green result to merge on.

Adding or removing a workflow step that carries a `uses:` line also moves the
`(×N)` count and the totals headline. That is the ×8→×9 case above, and the check
now fails on it rather than leaving it to a reader.

**The step blocks.** It ran `continue-on-error: true` from its adoption
([#81](https://github.com/sgort/ronl-business-api/issues/81)) until
[#83](https://github.com/sgort/ronl-business-api/issues/83) promoted it, waiting
on exactly one thing: evidence that the paragraph above — update the register on
the bump's own branch — is a habit that holds _here_, and not only in
linked-data-explorer, where it was proven over two bumps
([#66](https://github.com/sgort/linked-data-explorer/pull/66),
[#67](https://github.com/sgort/linked-data-explorer/pull/67)).

[#101](https://github.com/sgort/ronl-business-api/pull/101) supplied it.
Renovate bumped `zizmorcore/zizmor-action` from v0.6.2 to v0.6.4 and, as
described above, left this register behind; the register was then updated on
Renovate's branch and the check went green there, before any merge.

That same pull request is also the argument against waiting any longer. Before
the register was fixed, the check reported:

```
1 finding(s):
  [register] zizmorcore/zizmor-action: workflow pins cc914d7f3750… (v0.6.4)
             but SECURITY-PIPELINE.md records only 3dc1ecc9bcb9… (v0.6.2)
```

— while the step, the job and the pull request's checks list **all read
"success"**. `continue-on-error` rewrites the _step's_ reported conclusion as
well as the job's, and the honest result (`outcome: failure`) is not exposed by
the REST API at all, so nothing outside that one log knew. A check nobody can
see fail is not protecting anything; it is a check that has to be remembered,
which is the condition this register drifted in to begin with.

The cost, stated plainly: a network call now sits inside a required check, so a
GitHub API outage or rate limit can fail a gate unrelated to the change under
review. `--offline` is the answer if that ever bites — it keeps the register
half blocking and drops only the half that needs the network. Restoring
`continue-on-error` is not, because it restores the invisibility above.

## Pending work

This document records what _is_. Pending work lives in
[`docs/superpowers/plans/2026-08-28-ci-follow-ups.md`](docs/superpowers/plans/2026-08-28-ci-follow-ups.md),
following the same convention as the other follow-up lists in that directory.

Highest value there, and the only item on this page's exceptions list that is
fixable from our side: **pin the backend deploy bundle's dependencies**, which
today are resolved by an `npm install` with no lockfile, on a developer machine,
for the artifact that ships to production.
