import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store, type Grant } from '../src/store.js';

const client = (id: string) => ({ id, name: id, redirectUris: [], createdAt: 1 });

test('saving works again after a failed write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rwmcp-'));
    const store = new Store(dir);
    await store.load();
    const blocker = join(dir, 'state.json.tmp');
    await mkdir(blocker);
    await assert.rejects(store.addClient(client('a')));

    store.touchGrant({ lastUsedAt: 0 } as Grant);
    await new Promise((resolve) => setTimeout(resolve, 50));

    await rmdir(blocker);
    await store.addClient(client('b'));
    const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved.clients), ['a', 'b']);
});
