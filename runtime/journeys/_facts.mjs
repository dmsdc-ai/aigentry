// The `downgrade-decide` fact sheet, shared by E2E12 and REC05–REC12.
//
// Every field is `{observed, value}`; `observed:false` means the step could not
// see it, which is a different thing from a value of false. The defaults below
// are the sound case — everything observed, writers stopped, a verified
// preserved copy — so each case states only the one fact it is about.

export function facts(overrides = {}) {
  return {
    format: {
      layout: { observed: true, value: 2 },
      checkpointThrough: { observed: true, value: 1 },
      slots: { observed: true, value: 3 },
      deltaPresent: { observed: true, value: false },
      unknownFieldsPresent: { observed: true, value: false },
    },
    target: {
      observed: true,
      value: {
        layouts: [1, 2],
        readsCheckpoints: true,
        readsDelta: true,
        readsUnknownFields: true,
        reverseConversionProven: true,
      },
    },
    referencePoint: { observed: true, value: 2 },
    preserved: {
      observed: true,
      value: {
        // Exactly `verdict`, `digest`, `slots`. A sheet that still
        // carries `expectedDigest` states the other half of its own
        // comparison and is malformed by design; that half is `storeDigest`
        // (`downgrade_plan.rs:510-524`).
        verdict: 'verified',
        digest: 'digest-dummy',
        slots: 3,
      },
    },
    // The other half of the preserved-copy comparison is a fact of its
    // own, and a key this reader does not find at all is malformed, not
    // unobserved (`downgrade_plan.rs:446`). The sound default states it.
    storeDigest: { observed: true, value: 'digest-dummy' },
    writersStopped: { observed: true, value: true },
    explicitChoice: { observed: true, value: true },
    cancelled: { observed: true, value: false },
    ...overrides,
  };
}

/** The format half only, so a case can vary one layout fact at a time. */
export function format(overrides = {}) {
  return { format: { ...facts().format, ...overrides } };
}

/** The target reader's capabilities, varied one at a time. */
export function reader(overrides = {}) {
  return { target: { observed: true, value: { ...facts().target.value, ...overrides } } };
}
