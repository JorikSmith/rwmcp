import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { startHttpServer } from '../src/http.js';
import { OAuthServer } from '../src/oauth.js';
import { Store } from '../src/store.js';

const env = {
    REMNAWAVE_BASE_URL: 'http://127.0.0.1:9',
    REMNAWAVE_API_TOKEN: 'x',
    PUBLIC_URL: 'http://127.0.0.1',
};

test('a malformed URL gets 400 and the server keeps running', async () => {
    const config = { ...loadConfig(env), port: 0 };
    const store = new Store(await mkdtemp(join(tmpdir(), 'rwmcp-')));
    await store.load();
    const server = await startHttpServer(config, new OAuthServer(config, store));
    const { port } = server.address() as AddressInfo;
    try {
        const reply = await new Promise<string>((resolve, reject) => {
            const socket = connect(port, '127.0.0.1', () =>
                socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'),
            );
            let data = '';
            socket.on('data', (chunk) => (data += chunk));
            socket.on('error', reject);
            socket.on('close', () => resolve(data));
        });
        assert.match(reply, /^HTTP\/1\.1 400/);
        assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('COMPACT_TOOLS is off by default and only takes true or false', () => {
    assert.equal(loadConfig(env).compactTools, false);
    assert.equal(loadConfig({ ...env, COMPACT_TOOLS: 'true' }).compactTools, true);
    assert.throws(() => loadConfig({ ...env, COMPACT_TOOLS: 'yes' }), /COMPACT_TOOLS/);
});
