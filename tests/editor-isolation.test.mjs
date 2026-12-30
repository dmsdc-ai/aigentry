import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));

function isolatedEditor(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'editor-only-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Leave out the optional session provider so /api/state cannot probe the host.
  for (const dir of ['apps/server', 'modules/tasks']) {
    fs.cpSync(join(source, dir), join(root, dir), {
      recursive: true,
      filter: path => path !== join(source, 'apps/server/sessions.mjs'),
    });
  }
  assert.equal(fs.existsSync(join(root, 'modules/sync')), false);
  return {
    data: join(root, 'data'),
    load: name => import(pathToFileURL(join(root, 'apps/server', name)).href),
  };
}

function exchange(server, path, change) {
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  return new Promise((resolve, reject) => {
    const req = request({
      host: address, port, path, agent: false, method: change ? 'POST' : 'GET',
      headers: change ? {
        Origin: 'http://127.0.0.1:' + port, 'X-Aigentry': '1', 'Content-Type': 'application/json',
      } : {},
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('local editor request timed out')));
    req.end(change && JSON.stringify(change));
  }).then(({ status, body }) => {
    assert.equal(status, 200, path + ' returned ' + body);
    return JSON.parse(body);
  });
}

test('primary editor saves and reopens local records without modules/sync', async t => {
  const { load, data } = isolatedEditor(t);
  // Import failures must fail this test even when web-api.test.mjs skips.
  const { startServer } = await load('main.mjs');
  const records = [
    { source: 'current', kind: 'task', id: '1368', revision: 1,
      body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'high', note: 'Offline' } },
    { source: 'current', kind: 'note', id: 'route', revision: 1,
      body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' } },
  ];
  for (const firstOpen of [true, false]) {
    const server = await startServer({ data, port: 0 });
    try {
      if (firstOpen) {
        for (const { revision, ...record } of records) {
          const saved = await exchange(server, '/api/change', {
            ...record, base: 0, changeId: 'save-' + record.id,
          });
          assert.equal(saved.conflict, false);
          assert.equal(saved.receipt.status, 'applied');
          assert.equal(saved.receipt.durable, true);
          assert.equal(saved.receipt.revision, revision);
        }
      }
      const state = await exchange(server, '/api/state');
      assert.equal(state.slots, records.length);
      assert.equal(state.records.length, records.length);
      for (const record of records) {
        assert.deepEqual(state.records.find(row => row.id === record.id), record);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
});

function diskState(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  const metadata = [stat.ino, stat.mode, stat.ctimeNs, stat.mtimeNs];
  if (stat.isDirectory()) {
    return [metadata, fs.readdirSync(path).sort().map(name => [name, diskState(join(path, name))])];
  }
  assert.ok(stat.isFile(), 'unexpected entry in private store');
  return [metadata, fs.readFileSync(path)];
}

test('strict receive without sync returns false and leaves the empty editor untouched', async t => {
  const { load, data } = isolatedEditor(t);
  const { openDataStore, receiveApprovedWindow } = await load('store-api.mjs');
  const editor = openDataStore(data);
  assert.equal(editor.store.snapshot().slots, 0);
  const before = diskState(data);
  // Pass the envelope shape check without granting a device or any authority.
  const envelope = Object.freeze({ device: null, scope: null, window: null, owner: null });
  assert.equal(await receiveApprovedWindow(editor, envelope), false);
  assert.deepEqual(diskState(data), before);
  assert.equal(openDataStore(data).store.snapshot().slots, 0);
});
