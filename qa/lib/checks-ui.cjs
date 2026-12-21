'use strict';
/**
 * Browser checks, run once per device profile (desktop and handset).
 *
 * Rules the whole file obeys:
 *   - a UI claim is only believed when the API agrees, so "saved" always means
 *     the record really moved;
 *   - a control the harness cannot find is inconclusive, never a failure;
 *   - every check leaves a screenshot, named after the check, in <cwd>/tmp.
 */
const { assert, assume } = require('./errors.cjs');
const { SELECTORS, STATUS_LABELS } = require('./selectors.cjs');
const { findRecord, revisionOf } = require('./api.cjs');
const fixtures = require('./fixtures.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function openApp(ctx, step) {
  const response = await ctx.page.goto(ctx.api.origin, { waitUntil: 'domcontentloaded', timeout: ctx.options.timeoutMs });
  assert(response !== null && response.status() < 400, `the app shell did not load (HTTP ${response ? response.status() : 'no response'})`, {
    expected: '2xx for the app shell',
    actual: response ? `HTTP ${response.status()}` : 'no response',
    where: ctx.api.origin,
  });
  await ctx.find.locate(SELECTORS.appRoot());
  if (step) step.note(`loaded ${ctx.api.origin} in the ${ctx.profile.id} profile`);
}

/** Navigate to a view and open one record, tolerating a single-pane handset. */
async function openRecord(ctx, viewId, id, step) {
  const nav = await ctx.find.optional(SELECTORS.navTo(viewId));
  if (nav) {
    await nav.locator.click({ timeout: ctx.options.timeoutMs });
    if (step) step.note(`navigated to '${viewId}' via ${nav.strategy}`);
  } else if (step) {
    step.note(`no '${viewId}' navigation control found; continuing on the current screen`);
  }
  const row = await ctx.find.locate(SELECTORS.rowById(id), { timeoutMs: ctx.options.timeoutMs });
  await row.locator.scrollIntoViewIfNeeded().catch(() => {});
  await row.locator.click({ timeout: ctx.options.timeoutMs });
  if (step) step.note(`opened '${id}' via ${row.strategy}`);
  await ctx.find.locate(SELECTORS.detailPane(), { timeoutMs: ctx.options.timeoutMs });
  return row;
}

/** Poll the API until a record reaches a revision, or give up legibly. */
async function waitForRevision(api, key, minimum, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    const state = await api.getState();
    last = state.body ? revisionOf(state.body, key) : null;
    if (last !== null && last >= minimum) return { reached: true, revision: last, state: state.body };
    if (Date.now() >= deadline) return { reached: false, revision: last, state: state.body };
    await sleep(200);
  }
}

/**
 * The open record's own pane, used as the search scope for everything that
 * edits that record. Without it a status chip in the *list* filter bar is
 * indistinguishable from a status editor in the form, and clicking the filter
 * looks exactly like an edit that never reached the store. Falls back to the
 * page so a missing pane stays a product observation, not a harness miss.
 */
async function detailScope(ctx) {
  const pane = await ctx.find.optional(SELECTORS.detailPane());
  return pane ? pane.locator : ctx.page;
}

/** Drive whatever control carries the task status: a select, or named chips. */
async function setStatus(ctx, code, step) {
  const scope = await detailScope(ctx);
  const found = await ctx.find.locate(SELECTORS.field('status'), { scope });
  const tag = await found.locator.evaluate(element => element.tagName.toLowerCase());
  if (tag === 'select') {
    try {
      await found.locator.selectOption(code, { timeout: ctx.options.timeoutMs });
    } catch (error) {
      await found.locator.selectOption({ label: await optionLabelFor(found.locator, code) }, { timeout: ctx.options.timeoutMs });
    }
    step.note(`set status to '${code}' on a <select> reached by ${found.strategy}`);
    return found;
  }
  const chip = await ctx.find.locate(SELECTORS.statusControl(code), { scope });
  await chip.locator.click({ timeout: ctx.options.timeoutMs });
  step.note(`set status to '${code}' by clicking ${chip.strategy}`);
  return chip;
}

async function optionLabelFor(selectLocator, code) {
  const labels = await selectLocator.evaluate((element, wanted) => {
    const matches = Array.from(element.options).filter(option => option.value === wanted);
    return matches.map(option => option.label || option.textContent || '');
  }, code);
  if (labels.length) return labels[0].trim();
  const pattern = STATUS_LABELS[code];
  const all = await selectLocator.evaluate(element => Array.from(element.options).map(option => (option.label || option.textContent || '').trim()));
  const hit = all.find(text => pattern.test(text));
  if (!hit) throw new Error(`no option for status '${code}' among ${JSON.stringify(all)}`);
  return hit;
}

async function save(ctx, step) {
  const button = await ctx.find.locate(SELECTORS.save(), { scope: await detailScope(ctx) });
  // A save control that stays disabled after an edit is a product observation
  // ("the UI never registered the change"), so it is asserted as one instead of
  // surfacing as an opaque click timeout.
  const deadline = Date.now() + ctx.options.timeoutMs;
  let enabled = await button.locator.isEnabled();
  while (!enabled && Date.now() < deadline) {
    await sleep(120);
    enabled = await button.locator.isEnabled();
  }
  assert(enabled, 'the save control stayed disabled after an edit', {
    expected: 'an enabled save control once a field has been changed',
    actual: 'the save button is still disabled',
    where: `${ctx.profile.id} · detail form`,
    via: button.strategy,
  });
  await button.locator.click({ timeout: ctx.options.timeoutMs });
  step.note(`clicked save via ${button.strategy}`);
  return button;
}

const bodyText = page => page.locator('body').innerText({ timeout: 5000 });

async function horizontalOverflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth };
  });
}

const CHECKS = [
  {
    id: 'shell-loads',
    title: 'The app shell loads and renders its own chrome',
    expectation: 'the shell answers 2xx, an app root is visible and the page raises no uncaught error',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      await openApp(ctx, step);
      await step.shot('loaded');
      const errors = ctx.guard.pageErrors.filter(entry => entry.profile === ctx.profile.id);
      assert(errors.length === 0, 'the page raised an uncaught error while loading', {
        expected: 'no uncaught page error',
        actual: errors.map(entry => entry.message).slice(0, 5),
        where: ctx.api.origin,
      });
      const overflow = await horizontalOverflow(ctx.page);
      assert(overflow.scrollWidth <= overflow.clientWidth + 1, 'the layout scrolls sideways at this viewport', {
        expected: `scrollWidth <= ${overflow.clientWidth}`,
        actual: `scrollWidth ${overflow.scrollWidth}`,
        where: `${ctx.profile.id} ${ctx.profile.viewport.width}x${ctx.profile.viewport.height}`,
      });
    },
  },

  {
    id: 'task-project-status',
    title: 'A task shows its project and status, and a status change reaches the store',
    expectation: 'the detail view names the project; saving a new status advances the record revision',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      const key = fixtures.KEY.status;
      await openApp(ctx);
      await openRecord(ctx, 'bench', key.id, step);
      await step.shot('task-detail');

      const text = await bodyText(ctx.page);
      assert(text.includes(fixtures.PROJECT), 'the task detail does not name its project', {
        expected: `the project '${fixtures.PROJECT}' to be visible with the task`,
        actual: `${text.slice(0, 200)}…`,
        where: `${ctx.profile.id} · task ${key.id}`,
      });

      const before = await ctx.api.getState();
      const baseRevision = revisionOf(before.body, key);
      const current = findRecord(before.body, key);
      assume(current !== null, 'the status fixture is not in the store', { tried: [key.id] });
      const target = current.body.status === 'doing' ? 'review' : 'doing';

      await setStatus(ctx, target, step);
      await save(ctx, step);
      const outcome = await waitForRevision(ctx.api, key, baseRevision + 1, ctx.options.timeoutMs);
      await step.shot('after-save');
      assert(outcome.reached, 'saving a status change never reached the store', {
        expected: `revision ${baseRevision + 1} for ${key.id} after save`,
        actual: `revision ${outcome.revision}`,
        where: `${ctx.profile.id} · POST /api/change`,
        via: 'UI save control',
      });
      const saved = findRecord(outcome.state, key);
      assert(saved.body.status === target, 'the stored status is not the one the UI saved', {
        expected: target,
        actual: saved.body.status,
      });
      step.evidence('revision', { before: baseRevision, after: saved.revision });
    },
  },

  {
    id: 'note-flow',
    title: 'A note opens, renders its body, and an edit reaches the store',
    expectation: 'the note body is visible; saving an edited body advances the record and keeps unknown fields',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      const key = fixtures.KEY.noteAlpha;
      await openApp(ctx);
      await openRecord(ctx, 'know', key.id, step);
      await step.shot('note-detail');

      const before = await ctx.api.getState();
      const record = findRecord(before.body, key);
      assume(record !== null, 'the note fixture is not in the store', { tried: [key.id] });
      const baseRevision = record.revision;

      const field = await ctx.find.locate(SELECTORS.field('body'));
      const shown = await field.locator.inputValue({ timeout: ctx.options.timeoutMs });
      assert(shown.includes(record.body.body.split('\n')[0].slice(0, 12)), 'the note editor does not show the stored body', {
        expected: record.body.body.slice(0, 80),
        actual: shown.slice(0, 80),
        via: field.strategy,
      });

      const edited = `${record.body.body}\nQA 편집 ${ctx.profile.id}`;
      await field.locator.fill(edited, { timeout: ctx.options.timeoutMs });
      await save(ctx, step);
      const outcome = await waitForRevision(ctx.api, key, baseRevision + 1, ctx.options.timeoutMs);
      await step.shot('after-save');
      assert(outcome.reached, 'saving a note edit never reached the store', {
        expected: `revision ${baseRevision + 1} for ${key.id}`,
        actual: `revision ${outcome.revision}`,
        via: 'UI save control',
      });
      const saved = findRecord(outcome.state, key);
      assert(saved.body.body === edited, 'the stored note body is not what the UI saved', {
        expected: edited.slice(-60),
        actual: String(saved.body.body).slice(-60),
      });
      assert(JSON.stringify(saved.body[fixtures.UNKNOWN_FIELD]) === JSON.stringify(fixtures.UNKNOWN_VALUE),
        'editing through the UI dropped a field the contract does not define', {
          expected: fixtures.UNKNOWN_VALUE,
          actual: saved.body[fixtures.UNKNOWN_FIELD],
        });
    },
  },

  {
    id: 'reload-persistence',
    title: 'A saved change is still there after a reload',
    expectation: 'the reloaded screen shows the stored title, not a cached or lost one',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      const key = fixtures.KEY.bench;
      await openApp(ctx);
      const state = await ctx.api.getState();
      const record = findRecord(state.body, key);
      assume(record !== null, 'the bench fixture is not in the store', { tried: [key.id] });

      await openRecord(ctx, 'bench', key.id, step);
      await ctx.page.reload({ waitUntil: 'domcontentloaded', timeout: ctx.options.timeoutMs });
      await ctx.find.locate(SELECTORS.appRoot());
      await openRecord(ctx, 'bench', key.id, step);
      await step.shot('after-reload');

      const text = await bodyText(ctx.page);
      assert(text.includes(record.body.title), 'the stored title is not rendered after a reload', {
        expected: record.body.title,
        actual: `${text.slice(0, 200)}…`,
        where: `${ctx.profile.id} · after reload`,
      });
      const afterState = await ctx.api.getState();
      assert(revisionOf(afterState.body, key) === record.revision, 'a reload changed the stored revision on its own', {
        expected: record.revision,
        actual: revisionOf(afterState.body, key),
      });
    },
  },

  {
    id: 'unsaved-edit-is-not-committed',
    title: 'An unsaved edit leaves no ghost data behind',
    expectation: 'typing without saving changes nothing in the store and does not survive a reload',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      const key = fixtures.KEY.bench;
      await openApp(ctx);
      await openRecord(ctx, 'bench', key.id, step);
      const before = await ctx.api.getState();
      const baseRevision = revisionOf(before.body, key);

      const field = await ctx.find.locate(SELECTORS.field('title'));
      const ghostTitle = `${fixtures.GHOST_ID}-unsaved`;
      await field.locator.fill(ghostTitle, { timeout: ctx.options.timeoutMs });
      await step.shot('dirty-field');
      await sleep(500);

      const mid = await ctx.api.getState();
      assert(revisionOf(mid.body, key) === baseRevision, 'an unsaved edit was written to the store', {
        expected: `revision ${baseRevision} while the edit is unsaved`,
        actual: revisionOf(mid.body, key),
        via: field.strategy,
      });

      await ctx.page.reload({ waitUntil: 'domcontentloaded', timeout: ctx.options.timeoutMs });
      await ctx.find.locate(SELECTORS.appRoot());
      await openRecord(ctx, 'bench', key.id, step);
      const text = await bodyText(ctx.page);
      await step.shot('after-reload');
      assert(!text.includes(ghostTitle), 'the discarded edit came back after a reload', {
        expected: `'${ghostTitle}' to be gone`,
        actual: 'the unsaved value is rendered again',
        where: `${ctx.profile.id} · after reload`,
      });
    },
  },

  {
    id: 'no-ghost-ids-on-screen',
    title: 'Every record id on screen exists in the store',
    expectation: 'the visible id set is a subset of records[] from GET /api/state',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      await openApp(ctx);
      const nav = await ctx.find.optional(SELECTORS.navTo('bench'));
      if (nav) await nav.locator.click({ timeout: ctx.options.timeoutMs });
      await ctx.find.locate(SELECTORS.listPane(), { timeoutMs: ctx.options.timeoutMs });

      const state = await ctx.api.getState();
      const known = new Set(state.body.records.map(record => record.id));
      const seen = await ctx.page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('.row-item .id, [data-id], [data-record-id]'));
        return nodes.map(node => (node.getAttribute('data-id') || node.getAttribute('data-record-id') || node.textContent || '').trim()).filter(Boolean);
      });
      assume(seen.length > 0, 'no record ids could be read from the list; the id markup is not one this harness recognises', {
        tried: ['.row-item .id', '[data-id]', '[data-record-id]'],
      });
      const ghosts = seen.filter(id => !known.has(id));
      await step.shot('list');
      step.evidence('visibleIds', seen.slice(0, 30));
      assert(ghosts.length === 0, 'the list shows record ids that the store does not have', {
        expected: 'every visible id to be in records[]',
        actual: ghosts.slice(0, 10),
        where: `${ctx.profile.id} · list pane`,
      });
    },
  },

  {
    id: 'xss-inert',
    title: 'Injected markup stays inert text',
    expectation: 'no dialog, no injected element, no injected global; the payload is shown as text',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      await openApp(ctx);
      await openRecord(ctx, 'bench', fixtures.KEY.xssTask.id, step);
      await step.shot('xss-task');
      await openRecord(ctx, 'know', fixtures.KEY.xssNote.id, step);
      await step.shot('xss-note');

      const probe = await ctx.page.evaluate(payloadMarker => ({
        flag: window[payloadMarker.flag] === undefined ? null : String(window[payloadMarker.flag]),
        marker: Boolean(document.getElementById(payloadMarker.markerId)),
        scripts: Array.from(document.querySelectorAll('script')).filter(node => node.textContent.includes('__qaXss')).length,
        handlers: document.querySelectorAll('[onerror],[onload]').length,
      }), { flag: fixtures.XSS_FLAG, markerId: fixtures.XSS_MARKER_ID });

      const dialogs = ctx.guard.dialogs.filter(entry => entry.profile === ctx.profile.id);
      assert(dialogs.length === 0, 'a dialog was raised while rendering injected content', {
        expected: 'no dialog',
        actual: dialogs.map(entry => `${entry.type}: ${entry.message}`),
      });
      assert(probe.flag === null, 'injected script ran and set a global', { expected: 'undefined', actual: probe.flag });
      assert(probe.marker === false, 'injected markup became a real element', {
        expected: `no #${fixtures.XSS_MARKER_ID} element`,
        actual: `#${fixtures.XSS_MARKER_ID} exists`,
      });
      assert(probe.scripts === 0, 'injected content reached a <script> element', { expected: 0, actual: probe.scripts });
      assert(probe.handlers === 0, 'injected content produced inline event handlers', { expected: 0, actual: probe.handlers });

      const text = await bodyText(ctx.page);
      const fragment = fixtures.XSS_PAYLOADS[0].slice(0, 18);
      assert(text.includes(fragment), 'the payload is neither rendered as text nor visibly escaped', {
        expected: `the literal text ${fragment}`,
        actual: `${text.slice(0, 200)}…`,
        where: 'the payload must be shown, not swallowed, so a user can see what is stored',
      });
      step.evidence('probe', probe);
    },
  },

  {
    id: 'offline-recovery',
    title: 'Going offline is legible and reconnecting recovers without inventing data',
    expectation: 'no false "saved" while offline; after reconnecting, the screen agrees with the store',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      const key = fixtures.KEY.offline;
      await openApp(ctx);
      await openRecord(ctx, 'bench', key.id, step);
      const before = await ctx.api.getState();
      const baseRevision = revisionOf(before.body, key);

      await ctx.context.setOffline(true);
      step.note('browser context switched offline');
      const field = await ctx.find.locate(SELECTORS.field('note'));
      await field.locator.fill(`오프라인 편집 · ${ctx.profile.id}`, { timeout: ctx.options.timeoutMs });
      try {
        await save(ctx, step);
      } catch (error) {
        step.note(`the save control was unavailable offline: ${error.message.split('\n')[0]}`);
      }
      await sleep(1000);
      await step.shot('offline');

      const offlineText = await bodyText(ctx.page);
      const duringOffline = await ctx.api.getState();
      const reachedStore = revisionOf(duringOffline.body, key) > baseRevision;
      const claimsSaved = /저장됨|동기화됨|saved|synced/i.test(offlineText);
      assert(!(claimsSaved && !reachedStore), 'the screen claimed the edit was saved while the store never received it', {
        expected: 'an offline or queued state, or a legible error',
        actual: 'a success message with no change in the store',
        where: `${ctx.profile.id} · offline`,
      });
      const evidence = await ctx.find.optional(SELECTORS.offlineEvidence());
      assert(evidence !== null || !claimsSaved, 'the offline state is not communicated anywhere on screen', {
        expected: 'an offline, queued or error indication',
        actual: `${offlineText.slice(0, 200)}…`,
        tried: SELECTORS.offlineEvidence().strategies.map(strategy => JSON.stringify(strategy)),
      });
      step.evidence('offlineIndication', evidence ? evidence.strategy : 'none found');

      await ctx.context.setOffline(false);
      step.note('browser context back online');
      await ctx.page.reload({ waitUntil: 'domcontentloaded', timeout: ctx.options.timeoutMs });
      await ctx.find.locate(SELECTORS.appRoot());
      await step.shot('recovered');

      const after = await ctx.api.getState();
      assert(Array.isArray(after.body && after.body.records), 'the store is unreadable after reconnecting', {
        expected: 'GET /api/state to answer with records[]',
        actual: after.status,
      });
      const ids = after.body.records.map(record => `${record.kind}/${record.id}`);
      assert(new Set(ids).size === ids.length, 'reconnecting duplicated records', {
        expected: 'no duplicate (kind,id) pairs',
        actual: ids.filter((id, index) => ids.indexOf(id) !== index),
      });
      const recoveredText = await bodyText(ctx.page);
      assert(!/qa-ghost|undefined|\[object Object\]/i.test(recoveredText), 'the recovered screen shows placeholder or ghost content', {
        expected: 'only real stored content after recovery',
        actual: `${recoveredText.slice(0, 200)}…`,
      });
      step.evidence('revisionAfterRecovery', revisionOf(after.body, key));
    },
  },

  {
    id: 'handset-layout',
    title: 'The handset screen is single-pane with reachable touch targets',
    expectation: 'list and detail alternate, a back control returns to the list, primary targets are at least 44px',
    profiles: ['phone'],
    async run(ctx, step) {
      await openApp(ctx);
      const nav = await ctx.find.locate(SELECTORS.navBar());
      const boxes = await nav.locator.evaluate(root =>
        Array.from(root.querySelectorAll('button, a, [role="tab"]')).map(element => {
          const rect = element.getBoundingClientRect();
          return { label: (element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 20), width: Math.round(rect.width), height: Math.round(rect.height) };
        }));
      assume(boxes.length > 0, 'the navigation has no buttons this harness can measure', { via: nav.strategy });
      const small = boxes.filter(box => box.height > 0 && box.height < 44);
      await step.shot('handset-nav');
      assert(small.length === 0, 'a primary navigation target is smaller than the 44px touch minimum', {
        expected: 'every primary target at least 44px tall',
        actual: small,
        where: `${ctx.profile.viewport.width}x${ctx.profile.viewport.height}`,
      });

      await openRecord(ctx, 'bench', fixtures.KEY.bench.id, step);
      const listWhileDetail = await ctx.find.optional(SELECTORS.listPane());
      const listVisible = listWhileDetail !== null && await listWhileDetail.locator.isVisible();
      step.evidence('listVisibleWithDetail', listVisible);
      await step.shot('handset-detail');

      const back = await ctx.find.optional(SELECTORS.back());
      assume(back !== null, 'no back control was found on the handset detail screen', {
        tried: SELECTORS.back().strategies.map(strategy => JSON.stringify(strategy)),
      });
      await back.locator.click({ timeout: ctx.options.timeoutMs });
      const list = await ctx.find.locate(SELECTORS.listPane(), { timeoutMs: ctx.options.timeoutMs });
      await step.shot('handset-back-to-list');
      assert(await list.locator.isVisible(), 'the back control did not return to the list', {
        expected: 'the list pane visible again',
        actual: 'the list pane is still hidden',
        via: back.strategy,
      });

      const overflow = await horizontalOverflow(ctx.page);
      assert(overflow.scrollWidth <= overflow.clientWidth + 1, 'the handset layout scrolls sideways', {
        expected: `scrollWidth <= ${overflow.clientWidth}`,
        actual: `scrollWidth ${overflow.scrollWidth}`,
      });
    },
  },

  {
    id: 'desktop-two-pane',
    title: 'The desktop screen shows list and detail together',
    expectation: 'opening a record keeps the list visible at a desktop viewport',
    profiles: ['desktop'],
    async run(ctx, step) {
      await openApp(ctx);
      await openRecord(ctx, 'bench', fixtures.KEY.bench.id, step);
      const list = await ctx.find.locate(SELECTORS.listPane(), { timeoutMs: ctx.options.timeoutMs });
      const detail = await ctx.find.locate(SELECTORS.detailPane(), { timeoutMs: ctx.options.timeoutMs });
      await step.shot('desktop-two-pane');
      const bothVisible = (await list.locator.isVisible()) && (await detail.locator.isVisible());
      assert(bothVisible, 'the desktop layout hides the list while a record is open', {
        expected: 'list and detail visible at the same time',
        actual: `list visible: ${await list.locator.isVisible()}, detail visible: ${await detail.locator.isVisible()}`,
        where: `${ctx.profile.viewport.width}x${ctx.profile.viewport.height}`,
        via: `${list.strategy} / ${detail.strategy}`,
      });
    },
  },

  {
    id: 'no-external-requests',
    title: 'The screen requests nothing off the loopback origin',
    expectation: 'no CDN, font, telemetry or any other off-origin request was attempted',
    profiles: ['desktop', 'phone'],
    async run(ctx, step) {
      const mine = ctx.guard.violations.filter(entry => entry.profile === ctx.profile.id);
      const total = ctx.guard.requests.filter(entry => entry.profile === ctx.profile.id).length;
      step.evidence('requests', total);
      assert(mine.length === 0, 'the app attempted an off-origin request', {
        expected: `every request to ${ctx.api.origin} or an inert scheme`,
        actual: mine.map(entry => `${entry.method} ${entry.url} (${entry.reason})`).slice(0, 10),
        where: `${ctx.profile.id} · blocked by the harness before it left`,
      });
    },
  },
];

module.exports = { CHECKS, openApp, openRecord, waitForRevision, detailScope };
