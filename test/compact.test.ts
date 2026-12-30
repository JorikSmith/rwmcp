import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerCompactTools } from '../src/compact.js';
import { COMPONENT_SCHEMAS, OPERATIONS } from '../src/operations.generated.js';
import type { PanelClient } from '../src/panel.js';
import { registerTools } from '../src/tools.js';

const uuid = '11111111-1111-4111-8111-111111111111';

async function start(register: typeof registerTools, readOnly = false) {
    const calls: { name: string; input: any }[] = [];
    const panel = {
        invoke: async (operation: { name: string }, input: unknown) => {
            calls.push({ name: operation.name, input });
            return { password: 'secret-value' };
        },
    } as unknown as PanelClient;
    const server = new McpServer({ name: 'test', version: '1' });
    register(server, panel, OPERATIONS, COMPONENT_SCHEMAS, { readOnly, redactSecrets: true });
    const [left, right] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(left), client.connect(right)]);
    const call = async (name: string, args: Record<string, unknown>) => {
        const result = (await client.callTool({ name, arguments: args })) as any;
        return { error: result.isError === true, text: result.content[0].text as string };
    };
    return { calls, call, tools: (await client.listTools()).tools };
}

test('full mode still has one tool per operation', async () => {
    const { tools } = await start(registerTools);
    assert.equal(tools.length, OPERATIONS.length);
});

test('compact mode has three small tools', async () => {
    const { tools } = await start(registerCompactTools);
    assert.deepEqual(tools.map((tool) => tool.name), ['search', 'read', 'write']);
    assert.ok(JSON.stringify(tools).length < 5_000);
});

test('search ranks the obvious operation first and returns its schema', async () => {
    const { call } = await start(registerCompactTools);
    for (const [query, expected] of [
        ['create user', 'users_create_user'],
        ['update host', 'hosts_update_host'],
        ['list nodes', 'nodes_get_nodes'],
        ['restart node', 'nodes_restart_node'],
        ['create shared list', 'node_plugin_create_shared_list'],
        ['config profiles', 'config_profile_get_config_profiles'],
    ]) {
        const { operations } = JSON.parse((await call('search', { query })).text);
        const top = operations.slice(0, 3).map((item: any) => item.operation);
        assert.ok(top.includes(expected), `${query}: ${top}`);
        assert.equal(operations[0].input.type, 'object');
    }
    const all = JSON.parse((await call('search', {})).text);
    assert.equal(all.names.length, OPERATIONS.length);
});

test('every operation schema can be returned by search', async () => {
    const { call } = await start(registerCompactTools);
    for (let index = 0; index < OPERATIONS.length; index += 10) {
        const names = OPERATIONS.slice(index, index + 10).map((operation) => operation.name);
        const result = await call('search', { names });
        assert.equal(result.error, false, result.text);
        assert.equal(JSON.parse(result.text).operations.length, names.length);
    }
});

test('calls are validated, redacted and kept to their kind', async () => {
    const { call, calls } = await start(registerCompactTools);
    const read = await call('read', { operation: 'users_get_users', query: { size: '5' } });
    assert.equal(read.error, false, read.text);
    assert.doesNotMatch(read.text, /secret-value/);
    assert.equal(calls[0].input.query.size, 5);

    const { password } = JSON.parse(read.text);
    const body = { uuid, remark: password };
    assert.equal((await call('write', { operation: 'hosts_update_host', body })).error, false);
    assert.equal(calls[1].input.body.remark, 'secret-value');

    const wrongTool = await call('read', { operation: 'hosts_update_host', body: { uuid } });
    assert.match(wrongTool.text, /write tool/);
    const invalid = await call('write', { operation: 'hosts_update_host', body: { uuid: 'bad' } });
    assert.match(invalid.text, /body\.uuid/);
    const extra = await call('read', { operation: 'nodes_get_nodes', query: { page: 1 } });
    assert.equal(extra.error, true);
    assert.equal(calls.length, 2);
});

test('read-only compact mode hides changes', async () => {
    const { call, tools } = await start(registerCompactTools, true);
    assert.deepEqual(tools.map((tool) => tool.name), ['search', 'read']);
    const names = JSON.parse((await call('search', {})).text).names;
    assert.ok(names.includes('users_get_users') && !names.includes('users_create_user'));
    assert.match((await call('read', { operation: 'users_create_user' })).text, /Unknown operation/);
});
