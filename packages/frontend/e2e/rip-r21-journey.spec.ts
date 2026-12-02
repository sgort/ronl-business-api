import { expect, test, type Page } from '@playwright/test';
import { loginAsMedewerker } from './helpers/auth';
import { recordPendingCleanup } from './helpers/operaton-cleanup';
import { watchForRateLimit } from './helpers/rate-limit';
import { OPERATON_URL, operatonFetch, targetLabel } from './helpers/target';

/**
 * RIP fase 1 (R2.1) end to end — start the phase, work every task, reach
 * "Fase 1 voltooid → R2.2".
 *
 * This is the journey the infra board exists for, and the first one that
 * exercises the board as a *process* surface rather than a set of panels.
 * `infra-board-journey.spec.ts` covers the shell; this covers the work.
 *
 * ── Why the task order is not hard-coded ────────────────────────────────
 *
 * RipR21Process is not a straight line. After the intake report is accorded
 * it fans out — risicodossier, planning, PSU organiseren, and the automatic
 * Relatics workspace service task run alongside each other — so "the next
 * task" depends on how the engine schedules the branches. Rather than assert
 * an order the process does not guarantee, this drives whatever task is open:
 * read the name, look up how to fill its form, submit, repeat. The process
 * decides the order; the test only decides the answers.
 *
 * The three gateways are answered for the happy path — intake akkoord "ja",
 * both accorderingen "approved". The rework loops (Verbeteren kwaliteit, and
 * the two rejections) are deliberately not exercised here; they deserve their
 * own test rather than making this one conditional.
 *
 * ── What it asserts at the end ──────────────────────────────────────────
 *
 * Deltas, never absolutes. The Faseladder's "Gereed" and "Klaar" columns count
 * every instance in a shared engine, and other specs in this suite add their
 * own. So the baseline is read first and the assertion is +1 live on R2.1
 * Gereed and +1 live on R2.2 Klaar — the latter being the actual point: a
 * completed R2.1 is what makes a project ready for R2.2.
 *
 * Note those live counts come from `useLivePhaseCounts`, which is genuinely
 * derived from process state. PhaseDetail's own "Projecten die R2.x kunnen
 * starten" list is a different computation reading mock fixtures only, so it
 * does NOT move when this test completes — which is why nothing here asserts
 * against it.
 */

/** How to fill one form-js field, keyed by the field id in the .form file. */
type Field =
  | { id: string; kind: 'text'; value: string }
  | { id: string; kind: 'datetime' }
  | { id: string; kind: 'select'; option: RegExp }
  | { id: string; kind: 'radio'; option: RegExp }
  | { id: string; kind: 'check' };

interface TaskSpec {
  /** Matches the task name as Operaton reports it. */
  match: RegExp;
  fields: Field[];
  /** The form's own submit button — every RIP form labels it differently. */
  submit?: RegExp;
  /**
   * The task carries ronl:signatureRef in the BPMN, so the board renders
   * SigningPanel rather than a form: no fields, no submit button, and the
   * ValidSign poller completes it server-side. See signPhaseApproval.
   */
  signature?: true;
}

const TEXT = 'E2E — automated run';

/**
 * One entry per user task in RipR21Process. Only required fields are filled:
 * an optional field left blank is a truer reflection of how the form is used,
 * and keeps the run shorter.
 */
const TASK_SPECS: TaskSpec[] = [
  {
    match: /Aanleveren Projectplan/i,
    submit: /Submit intake/i,
    fields: [
      { id: 'Field_ProjectNumber', kind: 'text', value: 'E2E-001' },
      { id: 'Field_ProjectName', kind: 'text', value: 'E2E testproject' },
      { id: 'Field_ProjectType', kind: 'select', option: /onderhoud/i },
      { id: 'Field_Department', kind: 'select', option: /Infrastructuur/i },
      { id: 'Field_ContributorId', kind: 'text', value: 'E2E bijdrager' },
      { id: 'Field_ClientId', kind: 'text', value: 'E2E opdrachtgever' },
      { id: 'Field_ProjectScope', kind: 'text', value: TEXT },
      { id: 'Field_ProjectFinances', kind: 'text', value: '100000' },
      { id: 'Field_ProjectTimeline', kind: 'text', value: '10 weken' },
    ],
  },
  {
    match: /Organiseren intake-overleg/i,
    submit: /^Submit$/i,
    fields: [
      { id: 'Field_IntakeMeetingDate', kind: 'datetime' },
      { id: 'Field_IntakeMeetingLocation', kind: 'text', value: 'Lelystad' },
      { id: 'Field_IntakeMeetingParticipants', kind: 'text', value: TEXT },
      { id: 'Field_InviteSent', kind: 'check' },
      { id: 'Field_ProjectPlanAttached', kind: 'check' },
    ],
  },
  {
    match: /Uitvoeren intake-overleg/i,
    submit: /Beslissing vastleggen/i,
    fields: [
      { id: 'Field_OverlegDatum', kind: 'datetime' },
      { id: 'Field_OverlegAanwezig', kind: 'text', value: TEXT },
      { id: 'Field_Bevindingen', kind: 'text', value: TEXT },
      // The gateway. "nee" routes to Verbeteren kwaliteit and loops.
      { id: 'Field_IntakeAkkoord', kind: 'radio', option: /^Ja/i },
    ],
  },
  {
    match: /Aanvullen Projectplan 2/i,
    submit: /Submit intake report/i,
    fields: [
      { id: 'Field_IntakeDecisions', kind: 'text', value: TEXT },
      { id: 'Field_IntakeAgreements', kind: 'text', value: TEXT },
      { id: 'Field_ConfirmedScope', kind: 'text', value: TEXT },
      { id: 'Field_ConfirmedBudget', kind: 'text', value: '100000' },
      { id: 'Field_ConfirmedTimeline', kind: 'text', value: '10 weken' },
    ],
  },
  // Must precede the generic /Accorderen Projectplan/ entry below: .find()
  // takes the first match, and only "4. Uitgangspunten VO-fase" carries
  // ronl:signatureRef. "2. Intake-verslag" is still an ordinary form.
  {
    match: /Accorderen Projectplan 4/i,
    signature: true,
    fields: [],
  },
  {
    match: /Accorderen Projectplan/i, // 2. Intake-verslag only; 4 signs, above
    submit: /Submit decision/i,
    fields: [{ id: 'Field_ApprovalStatus', kind: 'radio', option: /^Approved/i }],
  },
  {
    match: /Opstellen risicodossier|Opstellen risicossier/i,
    submit: /^Submit$/i,
    fields: [
      { id: 'Field_RiskFileReference', kind: 'text', value: 'REL-E2E-001' },
      { id: 'Field_RiskFileDate', kind: 'datetime' },
      { id: 'Field_RiskFilePreparedBy', kind: 'text', value: 'E2E projectbeheersing' },
      { id: 'Field_RiskFileSummary', kind: 'text', value: TEXT },
      { id: 'Field_RiskFileComplete', kind: 'check' },
    ],
  },
  {
    match: /Opstellen planning/i,
    submit: /Planning vastleggen/i,
    fields: [
      { id: 'Field_PlanningStartdatum', kind: 'datetime' },
      { id: 'Field_PlanningEinddatum', kind: 'datetime' },
      { id: 'Field_PlanningMijlpalen', kind: 'text', value: TEXT },
      { id: 'Field_NotificatiePL', kind: 'check' },
      { id: 'Field_NotificatieOndersteuner', kind: 'check' },
      { id: 'Field_NotificatieWijze', kind: 'select', option: /E-mail/i },
    ],
  },
  {
    match: /Initi[eë]ren \/ organiseren PSU|Initieren \/ organiseren PSU/i,
    submit: /^Submit$/i,
    fields: [
      { id: 'Field_PsDate', kind: 'datetime' },
      { id: 'Field_PsLocation', kind: 'text', value: 'Lelystad' },
      { id: 'Field_PsParticipants', kind: 'text', value: TEXT },
      { id: 'Field_PsPresentationReady', kind: 'check' },
      { id: 'Field_PsInviteSent', kind: 'check' },
    ],
  },
  {
    match: /Uitvoeren PSU/i,
    submit: /Submit PSU notes/i,
    fields: [
      { id: 'Field_PsOutcomes', kind: 'text', value: TEXT },
      { id: 'Field_PsActionPoints', kind: 'text', value: TEXT },
      { id: 'Field_ProjectManager', kind: 'text', value: 'E2E projectleider' },
    ],
  },
  {
    match: /Aanvullen Projectplan 4/i,
    submit: /Uitgangspunten indienen/i,
    fields: [
      { id: 'Field_VOScope', kind: 'text', value: TEXT },
      { id: 'Field_VOBudget', kind: 'text', value: '250000' },
      { id: 'Field_VOTimeline', kind: 'text', value: '20 weken' },
      { id: 'Field_RisicoReferentie', kind: 'text', value: 'REL-E2E-001' },
      { id: 'Field_RisicoSamenvatting', kind: 'text', value: TEXT },
      { id: 'Field_KMSFormatReady', kind: 'check' },
    ],
  },
  {
    match: /Houden overleg|Overleg uitgangspunten/i,
    submit: /Overleg vastleggen/i,
    fields: [
      { id: 'Field_OverlegDatum', kind: 'datetime' },
      { id: 'Field_OverlegLocatie', kind: 'text', value: 'Lelystad' },
      { id: 'Field_OverlegDeelnemers', kind: 'text', value: TEXT },
      { id: 'Field_OverlegNotulen', kind: 'text', value: TEXT },
      { id: 'Field_OverlegBeslissingen', kind: 'text', value: TEXT },
      { id: 'Field_OverlegAdvies', kind: 'text', value: TEXT },
      { id: 'Field_OverlegAkoordVerwacht', kind: 'radio', option: /^Ja/i },
    ],
  },
];

/**
 * Fills one form-js field.
 *
 * Every id is matched with "ends with" because form-js prefixes a random
 * per-render token: `fjs-form-<token>-Field_ProjectNumber`. Selects need the
 * separate `-display` element — the labelled input is a visually hidden,
 * zero-size value holder that cannot be clicked. Both quirks are the same ones
 * documented in caseworker-journey.spec.ts.
 */
async function fillField(page: Page, field: Field) {
  const input = page.locator(`[id$="-${field.id}"]`).first();

  switch (field.kind) {
    case 'text':
      await input.fill(field.value);
      return;
    case 'datetime': {
      // Typing into a form-js datetime is unreliable: the input is a flatpickr
      // whose id gets a `-date` suffix, it expects mm/dd/yyyy, and a filled
      // value is not necessarily committed to form state — the field then
      // submits empty and validation blocks with no error rendered anywhere,
      // which showed up as a run that stalled on a form that looked complete.
      // Clicking a day is what flatpickr actually commits. Today always exists
      // and is always valid, and no field here constrains which date it is.
      const container = page
        .locator('.fjs-form-field')
        .filter({ has: page.locator(`[id$="-${field.id}-date"]`) })
        .first();
      await container.locator('input.flatpickr-input').click();
      await container.locator('.flatpickr-day.today').first().click();
      return;
    }
    case 'check':
      await input.check();
      return;
    case 'select':
      // The visible trigger is `-display`; the labelled input is a
      // visually-hidden value holder that cannot be clicked. Options are plain
      // divs — form-js gives them no `option` role, so getByRole finds nothing
      // and the click hangs until the test times out.
      await page.locator(`[id$="-${field.id}-display"]`).first().click();
      await page.locator('.fjs-dropdownlist-item', { hasText: field.option }).first().click();
      return;
    case 'radio':
      await page.getByRole('radio', { name: field.option }).first().check();
      return;
  }
}

/**
 * Gives the task the eDOCS document it asks for, when it asks for one: Uitvoeren
 * PSU cannot be completed without its PSU-presentatie. Call it once the form is
 * there, because the form appears only after the documents are read; a task
 * without the block then asks for none (as in models from before
 * linked-data-explorer#362).
 *
 * Picks from the projectmap when that lists a document, so a run adds nothing
 * to eDOCS. Otherwise it uploads a small text file, which a project without a
 * projectmap needs. Against a live eDOCS that file stays in its library.
 */
async function linkTaskDocument(page: Page, name: string): Promise<void> {
  const block = page.locator('.ripdoc-task');
  if ((await block.count()) === 0) return;

  const listed = block.locator('fieldset.ripdoc-ws');
  const failed = block.locator('.ripdoc-error');
  await expect(
    listed.or(failed).first(),
    `the projectmap for "${name}" neither listed nor failed`
  ).toBeVisible({ timeout: 30_000 });

  const rows = listed.getByRole('radio');
  if ((await rows.count()) > 0) {
    // click, not check: the radio turns on only after the link is stored.
    await rows.first().click();
  } else {
    await block.locator('input[type="file"]').setInputFiles({
      name: 'e2e-psu-presentatie.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('E2E — automated run, safe to delete'),
    });
  }
  await expect(
    block.getByText('Alles compleet.'),
    `the document for "${name}" was not linked`
  ).toBeVisible({ timeout: 30_000 });
}

/** Reads the live badge on a Faseladder row, e.g. "40 1 LIVE" -> 1. */
async function liveCount(page: Page, phase: RegExp, column: 'klaar' | 'gereed'): Promise<number> {
  const row = page.locator('table tr', { hasText: phase }).first();
  const cells = row.locator('td');
  // Columns: Fase | Status | Trekker | Sluit met | Klaar | WIP | Gereed
  const cell = cells.nth(column === 'klaar' ? 4 : 6);
  const badge = cell.locator('.pb-live-badge');
  if ((await badge.count()) === 0) return 0;
  return Number((await badge.innerText()).replace(/\D+/g, ''));
}

/**
 * Opens the Faseladder and returns the live baselines this spec measures
 * against, taken from the GET /rip/phases/counts response the table is built
 * from.
 *
 * Not from the rendered badges. The heading renders before the counts answer
 * and the badges paint a tick after, so sampling the table read 0 against a
 * real "after". Waiting for a badge instead is no better: FaseladderOverview
 * renders none at all when a live count is 0, which on a fresh engine -- no R2.1
 * ever completed -- is R2.2's Klaar, so the wait can never end. From the
 * response, 0 is just 0.
 */
async function openFaseladder(page: Page): Promise<{ gereedR21: number; klaarR22: number }> {
  const counts = page.waitForResponse(
    (r) => r.url().includes('/rip/phases/counts') && r.request().method() === 'GET',
    { timeout: 30_000 }
  );
  await page.locator('.v2-tabs button', { hasText: 'Beheer' }).first().click();
  await page.locator('.v2-rail button', { hasText: 'Faseladder' }).first().click();
  await expect(page.getByRole('heading', { name: 'Faseladder' })).toBeVisible();
  const body = (await (await counts).json()) as {
    data?: { counts?: Record<string, { wip: number; gereed: number }> };
  };
  // Keyed by process definition key, not phase code.
  const r21 = body.data?.counts?.RipR21Process ?? { wip: 0, gereed: 0 };
  const r22 = body.data?.counts?.RipR22Process ?? { wip: 0, gereed: 0 };
  return {
    gereedR21: r21.gereed,
    // R2.2's Klaar is derived, as getKlaarCounts derives it:
    // gereed[R2.1] - wip[R2.2] - gereed[R2.2], floored at 0.
    klaarR22: Math.max(0, r21.gereed - r22.wip - r22.gereed),
  };
}

/**
 * Identity for the project this spec starts.
 *
 * aac0357 (v2026.09.8) made Projectnummer and Projectnaam required when R2.1 is
 * started from its own detail page, and gated the button on both. Before that a
 * fallback-started instance carried no identity at all and the board fell back
 * to "Nieuw R2.1-project · intake open" with the instance id prefix as its
 * number, which is what the assertions below used to have to settle for.
 *
 * Deliberately unmistakable rather than realistic: anyone finding this project
 * in the board should be able to see at a glance that a test left it behind.
 */
const PROJECT_NUMBER = 'E2E-26014';
const PROJECT_NAME = 'E2E — R2.1 journey (test, safe to delete)';

// Resolved per target (see helpers/target.ts). Pinned to localhost this spec
// would start its instance on the target under test and then poll a different
// engine for it: the skip guard below counts instances that are not the ones
// the run could pick, nextStep() never sees the task it is waiting for, and
// the journey times out with nothing to say for itself.
const OPERATON = OPERATON_URL;

/**
 * How many R2.1 instances are in flight.
 *
 * The UI cannot tell two of them apart: a fallback-started instance carries no
 * project number, so every one renders the same "RIP Fase 1 — R2.1" todo row.
 * A run that picks `.first()` with someone else's instance in flight will
 * happily work THAT process to completion and report success — which is
 * exactly what happened while this spec was being written, and it is
 * indistinguishable from a pass. So the spec refuses to start unless it can be
 * sure the instance it creates is the only one it could possibly pick.
 */
async function activeR21Instances(): Promise<Array<{ id: string; businessKey: string | null }>> {
  const res = await operatonFetch(
    `${OPERATON}/process-instance?processDefinitionKey=RipR21Process`
  );
  if (!res.ok) throw new Error(`Operaton returned ${res.status} listing R2.1 instances`);
  return (await res.json()) as Array<{ id: string; businessKey: string | null }>;
}

/**
 * Whether the engine has positively finished with this instance.
 *
 * Reads history rather than inferring completion from an absent runtime
 * instance. The version this replaces returned "finished" whenever the runtime
 * lookup came back not-ok, so one transient error from the engine ended the
 * journey six tasks in and reported it as an orderly finish — absence of
 * evidence read as evidence of completion.
 */
async function instanceFinished(instanceId: string): Promise<boolean> {
  const res = await operatonFetch(`${OPERATON}/history/process-instance/${instanceId}`);
  if (!res.ok) return false;
  return ((await res.json()) as { state?: string }).state === 'COMPLETED';
}

/**
 * Waits until the engine either has another task for us or has finished.
 *
 * Asking only "is it running?" is not enough: for a moment after the final
 * task the instance is still running while it completes its end event, and a
 * test that reads that as "more work coming" waits out its timeout on a task
 * that will never exist. Asking only "is there a task?" is not enough either,
 * because of the automatic Relatics step. Both questions, polled together.
 */
async function nextStep(instanceId: string, timeoutMs = 90_000): Promise<'task' | 'done'> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A task first: if one exists there is work to do regardless of anything
    // else the engine reports.
    const tasks = await operatonFetch(`${OPERATON}/task/count?processInstanceId=${instanceId}`);
    if (tasks.ok && ((await tasks.json()) as { count: number }).count > 0) return 'task';
    if (await instanceFinished(instanceId)) return 'done';
    if (Date.now() > deadline) {
      throw new Error(
        `instance ${instanceId} has neither an open task nor a COMPLETED history entry after ` +
          `${timeoutMs}ms — most likely stalled on the Relatics external task with no worker ` +
          `consuming it`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/**
 * Removes every trace of the instance this test created, pass or fail.
 *
 * Both halves matter. Deleting the runtime instance stops the next run's
 * precondition tripping over it. Deleting the *historic* record stops the
 * Faseladder's "Gereed" and "Klaar" live counters climbing by one per run —
 * which is not a tidiness point: those counters are product state that someone
 * reads to see how much work has been done, and a test that inflates them is
 * lying to whoever looks next. Twenty-four runs during development moved R2.1
 * Gereed by twenty-four before this was added.
 *
 * Unconditional rather than routed through operaton-cleanup's prompt. That
 * prompt lives in globalTeardown and is skipped whenever stdin is not a TTY,
 * so every piped or CI run left its record behind — which is exactly how the
 * counters drifted in the first place.
 *
 * A completed instance is gone from runtime already, so a 404 on the runtime
 * DELETE is the normal case and stays quiet; the history DELETE is the one
 * that does the work.
 *
 * Everything else is reported. Cleanup failures are how strays accumulate, and
 * a silent catch makes a failed delete indistinguishable from a successful
 * one — the run goes green either way and the leftover only surfaces later, as
 * a skipped run blocked by an instance nobody remembers creating. Reported
 * rather than thrown: this runs in afterEach, and a cleanup problem should not
 * overwrite the result of the journey that just ran.
 */
async function deleteInstance(id: string): Promise<void> {
  await del(`${OPERATON}/process-instance/${id}?skipCustomListeners=true`, 'runtime', [404]);
  await del(`${OPERATON}/history/process-instance/${id}`, 'history', []);
}

/** One DELETE, quiet on the statuses it expects, loud on anything else. */
async function del(url: string, what: string, expected: number[]): Promise<void> {
  let res: Response;
  try {
    res = await operatonFetch(url, { method: 'DELETE' });
  } catch (err) {
    console.warn(
      `[rip-r21-journey] ${what} cleanup could not reach the engine: ${(err as Error).message}. ` +
        `The instance is still there and will block the next run.`
    );
    return;
  }
  if (res.ok || expected.includes(res.status)) return;
  console.warn(
    `[rip-r21-journey] ${what} cleanup failed with HTTP ${res.status} for ${url}. ` +
      `The instance is still there and will block the next run.`
  );
}

/** Opens the running instance's project detail via the Mijn dag queue. */
async function openInstanceDetail(page: Page) {
  await page.locator('.v2-tabs button', { hasText: 'Mijn dag' }).first().click();
  await page
    .locator('.pb-todo-item', { hasText: 'RipR21Process' })
    .first()
    .click({ timeout: 60_000 });
}

/**
 * Work a task that requires a digital signature instead of a form.
 *
 * A task carrying ronl:signatureRef in the BPMN makes the board render
 * SigningPanel where a form would otherwise be, so there is no .fjs-form to
 * fill and no submit button to click. Completion happens server-side: the
 * ValidSign poller notices the signed package and completes the task. Nothing
 * the browser does here completes it, which is why the caller waits for the
 * task to leave the list rather than for a completion POST.
 *
 * STUB ONLY. Against a live tier this would send a real signature request from
 * the account's own registered sender, and the ceremony would be a real
 * validsign.eu page no test can drive. The iframe src is checked before
 * anything is clicked: the stub's URL is a path under the backend, a live one
 * is an absolute validsign.eu URL. That turns "someone ran E2E with live
 * credentials" from a real signature request into a clean test failure.
 */
async function signPhaseApproval(page: Page, name: string): Promise<void> {
  const panel = page.locator('.pb-sign-panel');
  await expect(panel, `signing panel for "${name}" never rendered`).toBeVisible({
    timeout: 20_000,
  });

  // Refuse BEFORE asking for anything. The ceremony-URL check further down
  // also catches a live backend, but only after POST /task/:id/package has
  // created a REAL ValidSign package, which then sits unsigned against the
  // licence -- the guard stopped the signature, not the request. The panel
  // publishes the backend's mode (SigningPanel, from the spec endpoint) so
  // this can be settled while nothing has been created yet.
  //
  // Skipped rather than failed, for the same reason the foreign-instance guard
  // above skips: a tier that signs for real is a fact about the environment,
  // not a defect in the journey, and reporting the two alike teaches people to
  // read red as noise. ACC is deliberately live (VALIDSIGN_LIVE_TIERS=
  // acceptance), so against it this is the expected outcome — flipping that
  // setting to get a green tick would disable the very thing acceptance exists
  // to exercise. The afterEach still runs on a skip, so the instance this
  // journey started is cleaned up rather than left to block the next run.
  const stub = await panel.getAttribute('data-validsign-stub');
  if (stub !== 'true') {
    const reason =
      `${targetLabel} signs with the real ValidSign (VALIDSIGN_STUB_MODE=false), and this ` +
      `journey will not request a binding signature. Nothing was created — the refusal ` +
      `happens before POST /task/:id/package. Run it against a target where ` +
      `VALIDSIGN_STUB_MODE=true.`;
    console.warn(`[rip-r21-journey] SKIPPED — ${reason}`);
    test.skip(true, reason);
  }

  await page.getByRole('button', { name: 'Onderteken nu' }).click();

  const frame = page.locator('iframe.pb-sign-frame');
  // SigningPanel's error state, which replaces the panel entirely.
  const failure = page.locator('.v2-taken-msg-error');

  // Race the two outcomes rather than waiting only for the iframe. Requesting
  // a signature can end in an error box instead of a ceremony -- which is what
  // a LIVE backend produced when this was first run in live mode -- and a
  // plain wait on the iframe then fails 30s later with "never appeared",
  // reporting the symptom while hiding both the reason and the message the
  // signer would have seen on screen.
  await expect(
    frame.or(failure),
    'neither a ceremony iframe nor an error appeared after requesting a signature. ' +
      'If the backend is running with VALIDSIGN_STUB_MODE=false, set it to true and ' +
      'restart: this test must never drive a live ValidSign ceremony.'
  ).toBeVisible({ timeout: 30_000 });

  if (await failure.isVisible().catch(() => false)) {
    const shown = (await failure.innerText()).replace(/\s+/g, ' ').trim();
    throw new Error(
      `the signing panel reported an error instead of opening a ceremony: "${shown}". ` +
        'If the backend is running with VALIDSIGN_STUB_MODE=false, set it to true and ' +
        'restart: this test must never drive a live ValidSign ceremony.'
    );
  }

  expect(
    await frame.getAttribute('src'),
    'refusing to drive a LIVE ValidSign ceremony from a test — set ' +
      'VALIDSIGN_STUB_MODE=true and restart the backend'
  ).toContain('/validsign/stub/ceremony/');

  // The stub ceremony is served by the backend, so it is cross-origin to the
  // frontend; frameLocator handles that, a nested page.locator would not.
  const ceremony = page.frameLocator('iframe.pb-sign-frame');
  await ceremony.getByRole('button', { name: 'Onderteken', exact: true }).click();
  await expect(
    ceremony.getByRole('heading', { name: 'Ondertekend' }),
    'the stub ceremony did not confirm the signature'
  ).toBeVisible({ timeout: 15_000 });
}

let rateLimit: ReturnType<typeof watchForRateLimit>;
let instanceId: string | null = null;

test.describe('RIP fase 1 (R2.1)', () => {
  test.beforeEach(async ({ page }) => {
    rateLimit = watchForRateLimit(page);
    await loginAsMedewerker(page, 'test-infra-flevoland', 'test123');
  });

  test.afterEach(async () => {
    // Removed here rather than left to globalTeardown's prompt: that prompt is
    // skipped when stdin is not a TTY, so an unattended run would leave the
    // instance behind and the NEXT run would fail its precondition.
    if (instanceId) {
      await deleteInstance(instanceId);
      instanceId = null;
    }
    const throttled = rateLimit.hit();
    if (throttled) throw new Error(throttled);
  });

  test('starts, works every task, and completes the phase', async ({ page }) => {
    test.slow(); // a dozen form submissions against a real engine

    // Skipped, not failed. A foreign instance means this spec cannot run — it
    // does not mean the journey is broken, and reporting the two the same way
    // teaches people to read red as noise. The run below never starts, so
    // there is nothing to assert about it either way.
    const inFlight = await activeR21Instances();
    if (inFlight.length > 0) {
      const blocking = inFlight.map((i) => `${i.businessKey ?? i.id} (${i.id})`).join(', ');
      const reason =
        `${inFlight.length} R2.1 instance(s) already running: ${blocking}. This spec cannot ` +
        `tell a foreign instance from its own — a fallback-started R2.1 carries no project ` +
        `number, so every one looks identical — and picking the wrong one would work someone ` +
        `else's process to completion and report a pass. Finish or delete them first: ` +
        `curl -X DELETE "${OPERATON}/process-instance/<id>?skipCustomListeners=true"`;
      // Printed as well as annotated: the list reporter shows the skip but not
      // always the reason, and the reason is the whole point.
      console.warn(`[rip-r21-journey] SKIPPED — ${reason}`);
      test.skip(true, reason);
    }

    // ── baseline ────────────────────────────────────────────────────────
    // Taken from the response the table is built from rather than from the
    // rendered badge: the badge paints a tick later, so reading it here caught
    // an empty cell and made "before" 0 against a real "after".
    // R2.2's Klaar is a DERIVED figure: gereed[R2.1] - wip[R2.2] - gereed[R2.2].
    // Only its delta belongs to this journey, so baseline it rather than
    // assuming R2.2 has no instances of its own. Asserting the absolute
    // gereedBefore + 1 passes only on an engine where nothing is in flight for
    // R2.2 -- one live R2.2 instance is enough to make a correct application
    // report one less, which is exactly what it should do.
    const { gereedR21: gereedBefore, klaarR22: klaarR22Before } = await openFaseladder(page);

    // ── start the phase from its own detail page ────────────────────────
    await page.locator('.v2-rail button', { hasText: 'R2.1' }).first().click();

    // Two buttons in this tab read "R2.1 starten" — this one, and the bulk
    // "start the selected projects" button in the other branch of the ternary
    // in PhaseDetail. They never render together today, so a bare getByRole
    // resolves; pinning it to the block the step means keeps that true if the
    // branches ever converge, rather than turning into a strict-mode violation
    // in whichever run happens to hit that state.
    const startForm = page.locator('.pb-new-project');
    const startButton = page.locator('.pb-new-project + button');
    await expect(startForm).toBeVisible();
    // A structural locator, so assert what it found before clicking it: if the
    // markup ever moves the button out from beside the form, this fails naming
    // the control it did find, instead of quietly clicking a different one.
    await expect(startButton).toHaveText(/R2\.1 starten/);

    // Required since aac0357: the button stays disabled until both are filled.
    // Filling them is also what gives the assertions below something to check —
    // an unnamed instance renders an em dash and a generic state label.
    await startForm.getByLabel('Projectnummer').fill(PROJECT_NUMBER);
    await startForm.getByLabel('Projectnaam').fill(PROJECT_NAME);
    await expect(startButton).toBeEnabled();

    const started = page.waitForResponse(
      (r) => r.url().includes('/process/RipR21Process/start') && r.request().method() === 'POST'
    );
    await startButton.click();
    const startBody = (await (await started).json()) as {
      data?: { businessKey?: string; processInstanceId?: string };
    };
    const businessKey = startBody.data?.businessKey;
    instanceId = startBody.data?.processInstanceId ?? null;
    expect(businessKey, 'the start response carries a businessKey to clean up by').toBeTruthy();
    // Also recorded for globalTeardown's prompt, as a backstop for the case
    // where the process is killed before afterEach can run at all.
    recordPendingCleanup(businessKey!);

    await expect(page.getByText(/R2\.1 gestart/)).toBeVisible({ timeout: 15_000 });

    // ── the instance carries the identity it was started with ───────────
    // The point of aac0357, asserted rather than assumed. Without this the
    // spec would pass just as happily against a build that dropped both
    // values on the floor: the process would start, the tasks would appear,
    // and the board would show an em dash and "Nieuw R2.1-project · intake
    // open" — the exact state the naming was introduced to remove.
    await page.locator('.pb-tabs button', { hasText: 'WIP' }).first().click();
    const wipRow = page.locator('.pb-instance-table tbody tr', { hasText: PROJECT_NUMBER });
    await expect(wipRow).toBeVisible({ timeout: 15_000 });
    await expect(wipRow).toContainText(PROJECT_NAME);

    // ── work every task the engine offers, in whatever order it offers ──
    await openInstanceDetail(page);

    const worked: string[] = [];
    // Separate from the task count on purpose: an iteration that only waits for
    // the next task to appear is not progress, and letting those consume the
    // same budget as real work is how a run ran out of iterations mid-journey.
    const MAX_ITERATIONS = 60;
    let finished = false;

    for (let guard = 0; guard < MAX_ITERATIONS; guard++) {
      const items = page.locator('.pb-taken-item');

      // An empty list means one of two very different things: the process is
      // finished, or the previous completion's refetch has not landed yet.
      // Treating the second as the first ended runs early with a partial
      // journey that still looked orderly. The engine is asked which it is.
      if ((await items.count()) === 0) {
        if ((await nextStep(instanceId!)) === 'done') {
          finished = true;
          break;
        }
        // The engine has a task, so give the list a chance to render it before
        // forcing anything. ProjectDetail fetches its tasks on mount, and
        // navigating away the instant the count reads 0 throws away the request
        // already in flight — then the remount starts another and the next
        // iteration throws that away too. That is a livelock, and it presented
        // as the journey stopping after six tasks with the engine plainly
        // holding a seventh.
        if (
          !(await items
            .first()
            .isVisible({ timeout: 5_000 })
            .catch(() => false))
        ) {
          // Genuinely not coming on its own — remount to refetch. The task list
          // is fetched on mount and has no other reason to refetch while
          // nothing is being completed.
          await openInstanceDetail(page);
        }
        await expect(
          items.first(),
          'the engine has an open task the board never rendered'
        ).toBeVisible({ timeout: 30_000 });
        continue;
      }

      const item = items.first();
      const name = (await item.locator('.pb-taken-item-name').innerText()).replace(/\s+/g, ' ');
      await item.click();

      const claim = page.getByRole('button', { name: /Taak claimen/ });
      if (await claim.isVisible().catch(() => false)) await claim.click();

      const spec = TASK_SPECS.find((s) => s.match.test(name));
      expect(spec, `no form recipe for task "${name}"`).toBeTruthy();

      // Claiming swaps the claim button for the form, so the form arrives on a
      // later render than the click. Filling straight away puts values into
      // inputs that are about to be replaced: the visible field then looks
      // filled, form state does not have it, and submit is silently blocked by
      // a required field with no error shown anywhere. Wait for the form's own
      // submit button before touching any field.
      if (spec!.signature) {
        await signPhaseApproval(page, name);
      } else {
        const submitButton = page.locator('.fjs-form button', { hasText: spec!.submit! });
        await expect(submitButton, `form for "${name}" never rendered`).toBeVisible({
          timeout: 20_000,
        });

        await linkTaskDocument(page, name);
        for (const field of spec!.fields) await fillField(page, field);

        // Waiting on the "Taak voltooid." message would never work: onCompleted
        // sets it and immediately calls onDone, which clears selectedTaskId and
        // unmounts the panel the message lives in. The completion POST is the
        // signal that survives.
        const completed = page.waitForResponse(
          (r) => /\/task\/[^/]+\/complete$/.test(r.url()) && r.request().method() === 'POST',
          { timeout: 30_000 }
        );
        await submitButton.click();
        const res = await completed;
        expect(res.status(), `completing "${name}" failed`).toBeLessThan(400);
      }

      // The list reloads after onDone; wait for this task to leave it before
      // reading the next one, or the same task gets picked up twice. This is
      // the signal for BOTH paths, but they wait on different things: a form
      // task has already had its completion POST confirmed above, while a
      // signature task is completed server-side by the ValidSign poller, so
      // the wait there is bounded by VALIDSIGN_POLL_INTERVAL_MS (15s default)
      // plus the refetch, not by anything the browser did.
      await expect(page.locator('.pb-taken-item', { hasText: name })).toHaveCount(0, {
        timeout: spec!.signature ? 90_000 : 20_000,
      });

      worked.push(name);
    }

    // Running out of iterations is not the same as finishing, and must never be
    // allowed to fall through to the assertions below. It did once: the loop
    // gave up with the instance still running, and the failure surfaced as
    // "Gereed expected 3, received 2" — a count that was perfectly correct for
    // a process that had not finished. The real fault was invisible.
    if (!finished) {
      const stillRunning = !(await instanceFinished(instanceId!));
      const open = await operatonFetch(`${OPERATON}/task?processInstanceId=${instanceId}`)
        .then((r) => (r.ok ? (r.json() as Promise<Array<{ name: string }>>) : []))
        .catch(() => []);
      throw new Error(
        `gave up after ${MAX_ITERATIONS} iterations without the process finishing. ` +
          `Worked ${worked.length} task(s): ${worked.join(' | ')}. ` +
          `Instance ${instanceId} still running: ${stillRunning}. ` +
          `Engine reports ${open.length} open task(s): ` +
          `${open.map((t) => t.name.replace(/\s+/g, ' ')).join(' | ') || '(none)'}.`
      );
    }

    // Every user task in the happy path, and nothing looping.
    expect(worked.length, `worked tasks: ${worked.join(' | ')}`).toBeGreaterThanOrEqual(11);
    expect(
      worked.filter((n) => /Verbeteren kwaliteit/i.test(n)),
      'no rework loop'
    ).toEqual([]);

    // ── the phase closed, and R2.2 became reachable ─────────────────────
    await openFaseladder(page);
    await expect
      .poll(() => liveCount(page, /R2\.1/, 'gereed'), { timeout: 20_000 })
      .toBe(gereedBefore + 1);
    // R2.2's "Klaar" is derived from R2.1's completions — getKlaarCounts reads
    // the predecessor's gereed — so it moves by the same one. This is the
    // assertion the whole journey exists for: finishing R2.1 is what makes a
    // project ready for R2.2.
    await expect
      .poll(() => liveCount(page, /R2\.2/, 'klaar'), { timeout: 20_000 })
      .toBe(klaarR22Before + 1);
  });
});
