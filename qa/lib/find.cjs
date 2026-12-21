'use strict';
/**
 * Resilient element resolution.
 *
 * locate() walks a purpose's strategies until one matches a visible element and
 * reports which strategy won, so the report always says how the element was
 * reached. When nothing matches within the deadline the result is Inconclusive
 * - "the harness could not see this control" - and never a product failure.
 *
 * A purpose may also declare `accept`: the element tag names that can possibly
 * be that control. This matters because an accessible-name strategy matches any
 * element carrying the name, including a heading or a group whose aria-label
 * merely contains the field word, and driving such an element is not a product
 * observation at all. A match outside `accept` is skipped, with the tag it found
 * recorded, and the remaining strategies are tried.
 */
const { Inconclusive } = require('./errors.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function describe(strategy) {
  if (strategy.kind === 'role') return `role=${strategy.role} name=${String(strategy.name)}`;
  if (strategy.kind === 'label') return `label=${String(strategy.label)}`;
  if (strategy.kind === 'text') return `text=${String(strategy.text)}`;
  if (strategy.kind === 'testId') return `testId=${strategy.testId}`;
  return `css=${strategy.css}`;
}

function build(scope, strategy) {
  if (strategy.kind === 'role') return scope.getByRole(strategy.role, strategy.name === undefined ? {} : { name: strategy.name });
  if (strategy.kind === 'label') return scope.getByLabel(strategy.label);
  if (strategy.kind === 'text') return scope.getByText(strategy.text);
  if (strategy.kind === 'testId') return scope.getByTestId(strategy.testId);
  return scope.locator(strategy.css);
}

/**
 * @param {object} spec
 * @param {import('playwright').Page} spec.page
 * @param {number} spec.timeoutMs
 * @param {(message:string)=>void} spec.note
 */
function createFinder(spec) {
  const { page, timeoutMs, note } = spec;

  /**
   * @param {{purpose:string, strategies:object[], accept?:string[]}} wanted
   * @param {{timeoutMs?:number, scope?:object, visible?:boolean}} [options]
   * @returns {Promise<{locator:object, strategy:string, purpose:string}>}
   */
  async function locate(wanted, options) {
    const opts = options || {};
    const scope = opts.scope || page;
    const deadline = Date.now() + (opts.timeoutMs === undefined ? timeoutMs : opts.timeoutMs);
    const errors = [];
    for (;;) {
      for (const strategy of wanted.strategies) {
        try {
          const locator = build(scope, strategy).first();
          if ((await locator.count()) === 0) continue;
          if (opts.visible !== false && !(await locator.isVisible())) continue;
          if (wanted.accept) {
            const tag = await locator.evaluate(element => element.tagName.toLowerCase());
            if (!wanted.accept.includes(tag)) {
              errors.push(`${describe(strategy)} -> matched <${tag}>, not ${wanted.accept.map(name => `<${name}>`).join(' or ')}`);
              continue;
            }
          }
          note(`${wanted.purpose}: matched by ${describe(strategy)}`);
          return { locator, strategy: describe(strategy), purpose: wanted.purpose };
        } catch (error) {
          errors.push(`${describe(strategy)} -> ${error.message.split('\n')[0]}`);
        }
      }
      if (Date.now() >= deadline) break;
      await sleep(120);
    }
    throw new Inconclusive(`UI affordance not found: ${wanted.purpose}`, {
      tried: wanted.strategies.map(describe),
      strategyErrors: errors.slice(0, 5),
    });
  }

  /** Same as locate(), but returns null instead of throwing. */
  async function optional(wanted, options) {
    try {
      return await locate(wanted, { timeoutMs: 1200, ...(options || {}) });
    } catch (error) {
      return null;
    }
  }

  async function exists(wanted, options) {
    return (await optional(wanted, options)) !== null;
  }

  /** Click whatever a purpose resolves to, scrolling it into view first. */
  async function click(wanted, options) {
    const found = await locate(wanted, options);
    await found.locator.scrollIntoViewIfNeeded().catch(() => {});
    await found.locator.click({ timeout: timeoutMs });
    return found;
  }

  /** Read the value of an input, textarea or select. */
  async function readValue(wanted, options) {
    const found = await locate(wanted, options);
    return { ...found, value: await found.locator.inputValue({ timeout: timeoutMs }) };
  }

  /** Replace the value of a text input or textarea. */
  async function fill(wanted, value, options) {
    const found = await locate(wanted, options);
    await found.locator.fill(value, { timeout: timeoutMs });
    return found;
  }

  return { locate, optional, exists, click, readValue, fill, describe };
}

module.exports = { createFinder, describe };
