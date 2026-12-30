import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireJournalLease } from '../modules/sync/journal-lease.mjs';

for (const operation of ['assertOwned', 'close']) {
  test(`lost owner fails on ${operation} and leaves the successor lease intact`, t => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-lease-')));
    let first, next;
    t.after(() => {
      try { first?.close(); }
      finally {
        try { next?.close(); }
        finally { rmSync(root, { recursive: true, force: true }); }
      }
    });
    first = acquireJournalLease(root);
    assert.throws(() => acquireJournalLease(root), { code: 'EEXIST' });
    first.assertOwned();
    renameSync(join(root, '.device-sync.lease'), join(root, 'displaced'));
    next = acquireJournalLease(root);
    assert.throws(() => first[operation](), /lost ownership/);
    first.close();
    next.assertOwned();
    assert.throws(() => acquireJournalLease(root), { code: 'EEXIST' });
    next.close();
    next.close();
    next = acquireJournalLease(root);
    next.assertOwned();
  });
}
