import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactSecrets, restoreSecrets } from '../src/redact.js';

const pem = ['-----BEGIN RSA PRIVATE KEY-----', 'KEYLINE1', 'KEYLINE2', '-----END RSA PRIVATE KEY-----'];
const config = {
    accounts: [{ user: 'visible', pass: 'secret-pass' }],
    certificates: [{ certificate: ['-----BEGIN CERTIFICATE-----', 'CERT'], key: pem }],
    inline: pem.join('\n'),
    decryption: 'secret-mlkem',
    peers: [{ preSharedKey: 'secret-shared', psk: 'secret-psk' }],
};

test('config secrets are hidden and restored unchanged', () => {
    const redacted = redactSecrets(config);
    assert.doesNotMatch(JSON.stringify(redacted), /secret-|KEYLINE/);
    assert.match(JSON.stringify(redacted), /visible.*CERT/);
    assert.deepEqual(restoreSecrets(redacted), config);
});

test('decryption none stays readable', () => {
    assert.deepEqual(redactSecrets({ decryption: 'none' }), { decryption: 'none' });
});
