# RIP roles: four vocabularies, one gap, and what closing it did not cover

Found on 2026-09-02 while correcting `RollenSection`'s role descriptions after
the RIP ladder was completed (R2.1 → R6.1, eleven modelled phases).

**The RIP process models addressed tasks to 34 candidate groups; the Keycloak
realm defined 6 of them. The measured effect was that 113 of the ladder's 201
user tasks — 56% — were never returned to the seeded infra user.**

Not "cannot claim". Not listed at all. `GET /v1/task` passes the caller's
Keycloak realm roles to Operaton as `candidateGroups`, so a task whose groups
all fall outside the caller's roles is filtered out before it reaches the
client. `task.routes.ts` states the assumption that made this invisible:

```ts
// Candidate groups in the BPMN map 1:1 to realm role names in this platform,
// so passing req.user.roles verbatim is correct.
```

The mapping was 6 of 34.

---

## The four lists

| List                  | What it is                                    | Source of truth                  |
| --------------------- | --------------------------------------------- | -------------------------------- |
| Keycloak realm roles  | What a person was granted                     | the realm — per environment      |
| BPMN candidate groups | Who a task is addressed to                    | the deployed process models      |
| `assignedRoles`       | What HR onboarding recorded                   | the `EmployeeRoleAssignment` DMN |
| `ROLE_DESCRIPTIONS`   | The line under each entry on Rollen & rechten | `RollenSection.tsx`              |

They are easy to conflate because they all use the `rip-` prefix. They are not
the same thing, and they are maintained separately even where they coincide.

### The fourth one is the easiest to miss

`RollenSection` renders `(onboardingRoles ?? jwtRoles)` — the HR onboarding
record **in preference to** the token, falling back to the token only when the
user has no profile. So Rollen & rechten does not show Keycloak roles at all
for a user who has been onboarded.

On ACC, `test-infra-flevoland` has both, and they disagree:

| Surface                              | Shows                                       | Count |
| ------------------------------------ | ------------------------------------------- | ----- |
| Profiel → Rollen                     | Keycloak realm roles, from the token        | 37    |
| Rollen & rechten → Toegewezen rollen | `assignedRoles`, from the onboarding record | 4     |

```
assignedRoles   : caseworker,rip-verkenner,rip-planner,rip-contractbeheer
candidateGroups : caseworker,rip-projectleider
```

`rip-verkenner`, `rip-planner` and `rip-contractbeheer` are not Keycloak roles
in any environment — they are DMN output strings. Worth stating plainly,
because the obvious reading of that page is that they are roles the user holds.

This also means granting realm roles does not change that page, which is
exactly how it presented: the 28 roles landed on ACC and Rollen & rechten went
on showing four. Nothing was broken; the two pages answer different questions.

### What it cost, before the fix

Counting each deployed model's user tasks against the roles the seeded
`test-infra-flevoland` held:

| Phase         | Tasks   | Visible | Invisible |
| ------------- | ------- | ------- | --------- |
| RipR21Process | 13      | 13      | 0         |
| RipR22Process | 9       | 3       | **6**     |
| RipR23Process | 12      | 6       | **6**     |
| RipR24Process | 18      | 13      | **5**     |
| RipR31Process | 12      | 12      | 0         |
| RipR32Process | 18      | 10      | **8**     |
| RipR41Process | 17      | 3       | **14**    |
| RipR51Process | 19      | 5       | **14**    |
| RipR52Process | 36      | 9       | **27**    |
| RipR54Process | 26      | 5       | **21**    |
| RipR61Process | 21      | 9       | **12**    |
| **Total**     | **201** | **88**  | **113**   |

It grew down the ladder: R4.1 onward was majority-invisible, and R5.2 — the
phase representing the whole execution period — showed 9 of its 36 tasks.

### Why nothing caught it

Only the task surfaces are affected, and the ones exercised most are not:

- **Affected**: Mijn dag and the infra task list, both reading `GET /v1/task`.
- **Not affected**: the Faseladder, its per-phase WIP and Gereed lists, and the
  portfolio. Those read `/v1/rip/phases/:code/active|completed`, which filter
  on the `municipality` process variable and never look at candidate groups.

The walkthrough scripts could not have surfaced it either: they complete tasks
straight over the Operaton REST API, which applies no candidate-group filter.

---

## What was changed

**`config/keycloak/ronl-realm.json`** — the 28 missing roles added and granted
to `test-infra-flevoland`, bringing the seed to 34 `rip-*` roles, matching the
ladder exactly. Applied as text edits rather than by re-serialising the JSON:
`json.dumps` reformats every `realmRoles` array in the file from one line to
many, turning a 28-role addition into a 470-line diff nobody can review.

**`RollenSection.tsx`** — every `rip-*` realm role now has a description.

The map is maintained **additively**. An entry for something that appears in no
list is harmless — it never renders. A missing entry for something that _does_
appear degrades the page to a bare identifier.

That rule survived two wrong turns, both worth recording. The first attempt
removed `rip-verkenner`, `rip-planner`, `rip-inkoop`, `rip-contractbeheer` and
`rip-toetser` for being absent from the realm seed. A screenshot of ACC then
showed three of them on the page, and the explanation offered was that ACC's
realm granted them and the seed was merely one environment's view. That was
**also wrong**: they are absent from every realm. They arrive from the
onboarding record — the fourth vocabulary — which nothing had looked at yet.

So the map keys on whatever the component might render, not on any single
source of truth, because there is no single source.

---

## What this does NOT cover

**Only the local seed was changed.** `config/keycloak/ronl-realm.json` is
imported when a local Keycloak is provisioned. ACC and production run their own
realms, and editing this file does not touch them.

So on ACC the gap stays open until the roles are created there too.
`scripts/keycloak-add-rip-roles.sh` does that against any Keycloak over the
Admin API, in preference to a realm import (SKIP policy skips what already
exists; OVERWRITE replaces whole definitions and would discard whatever ACC
configured by hand).

```bash
# Look first - creates nothing.
KEYCLOAK_URL=https://acc.keycloak.open-regels.nl \
  ADMIN_USER=<admin> \
  bash scripts/keycloak-add-rip-roles.sh --dry-run

# Then for real. Omitting ADMIN_PASSWORD makes it prompt, which keeps the
# password out of shell history.
KEYCLOAK_URL=https://acc.keycloak.open-regels.nl \
  ADMIN_USER=<admin> \
  bash scripts/keycloak-add-rip-roles.sh
```

It reads the role list from `config/keycloak/ronl-realm.json`, creates the ones
that are missing, grants them to `GRANT_USER` (default `test-infra-flevoland`;
set it empty to create roles without granting anyone), and re-reads the realm
afterwards to verify rather than trusting the status codes. Re-running is a
no-op.

Two things that will otherwise cost time:

- If the admin account lives in the application realm rather than `master`,
  pass `ADMIN_REALM=ronl`. The token error message says so explicitly.
- **A grant only reaches the user on their NEXT token.** Sign out and back in
  before judging whether the board changed.

**The two open modelling questions are unaffected by any of this.** Both were
already with the business owners, and both are about what the _candidate
groups_ should be:

1. Is `rip-beheerder` (R5.4, R6.1) the same party as
   `rip-beheerder-assetmanagement` (R2.1)? Two design sheets label the lane
   differently and the models followed each sheet.
2. Does an external party get a candidate group at all? `rip-opdrachtnemer` is
   the first non-internal party to occupy a lane — R5.2 gives the contractor
   eight activities of its own.

Both roles now exist, so answering either means removing or renaming one rather
than adding it. That is a smaller change than leaving them absent would have
been, and it does not block anything meanwhile.

## Test accounts per role

`test-infra-flevoland` holds every RIP role, so it sees every task and can
never show what a single role misses. The role accounts below do. All are in
`config/keycloak/ronl-realm.json`, municipality `flevoland`, password `test123`,
and none holds `caseworker`: the Infra-board and its document routes accept the
Infra and RIP roles themselves since #529, and an account with `caseworker`
would hide a route that still asks for it (#498).

| Account                          | RIP roles                                                                          | Document tasks it can work                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `test-infra-pl-flevoland`        | `rip-projectleider`                                                                | R2.1 _Uitvoeren PSU en aanvullen Projectplan_; R2.4 _Invullen ILS_, _Samenstellen Verzamelmap V&G_ |
| `test-infra-po-flevoland`        | `rip-projectondersteuner`                                                          | none in R2.1–R2.4                                                                                  |
| `test-infra-ao-flevoland`        | `rip-ao`                                                                           | none in R2.1–R2.4                                                                                  |
| `test-infra-aandrager-flevoland` | `rip-aandrager`                                                                    | R2.2 _Bespreken concept VO_                                                                        |
| `test-infra-ontwerper-flevoland` | `rip-ontwerper`, `rip-team`, `rip-kostenadviseur`, `rip-kosten-contractdeskundige` | the other R2.2 and R2.3 document tasks, and R2.4 _Opstellen Projectraming DO_                      |

Each also holds `infra-medewerker` and `infra-projectteam`. The realm file is
read only when Keycloak imports a new realm: on an existing local realm, and on
ACC and PROD, create or change the accounts by hand.
