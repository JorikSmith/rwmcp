import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod';
import type { OperationDescriptor } from './operations.js';
import type { OperationInput, PanelClient } from './panel.js';
import type { ComponentSchemas } from './schema.js';
import { callOperation, isDestructive, text, toolShape, type ToolOptions } from './tools.js';

const MAX_MATCHES = 20;
const FULL_MATCHES = 3;
const MAX_NAMES = 10;

function words(value: string): string[] {
    return value
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
        .map((word) => (word.length > 3 ? word.replace(/s$/, '') : word));
}

export function findOperations(
    operations: readonly OperationDescriptor[],
    query: string,
): OperationDescriptor[] {
    const terms = [...new Set(words(query.replace(/^\s*(list|show|find|view)\b/i, 'get')))];
    return operations
        .map((operation) => {
            const name = words(operation.name);
            const summary = words(operation.summary ?? '');
            const rest = `${operation.path} ${operation.description ?? ''}`.toLowerCase();
            let score = 0;
            for (const term of terms) {
                if (name.includes(term)) score += 4;
                else if (summary.includes(term)) score += 3;
                else if (operation.name.includes(term)) score += 2;
                else if (rest.includes(term)) score += 1;
            }
            const extra = name.filter((word) => !terms.includes(word)).length;
            return { operation, score, extra };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || a.extra - b.extra)
        .map((item) => item.operation);
}

export function registerCompactTools(
    server: McpServer,
    client: PanelClient,
    operations: readonly OperationDescriptor[],
    components: ComponentSchemas,
    options: ToolOptions,
): number {
    const available = operations.filter(
        (operation) => !options.readOnly || operation.kind === 'read',
    );
    const byName = new Map(available.map((operation) => [operation.name, operation]));

    const brief = (operation: OperationDescriptor) => ({
        operation: operation.name,
        tool: operation.kind,
        ...(isDestructive(operation) ? { destructive: true } : {}),
        summary: operation.summary,
    });
    const full = (operation: OperationDescriptor) => {
        const { $schema: _, ...input } = toJsonSchemaCompat(
            z.object(toolShape(operation, components, options)).strict(),
            { strictUnions: true, pipeStrategy: 'input' },
        );
        return {
            ...brief(operation),
            ...(operation.description && operation.description !== operation.summary
                ? { description: operation.description }
                : {}),
            endpoint: `${operation.method} ${operation.path}`,
            input,
        };
    };

    server.registerTool(
        'search',
        {
            description:
                'Find Remnawave panel operations. Pass English keywords in "query" to get matches; ' +
                `the best ${FULL_MATCHES} include their input schema. Pass exact operation names in "names" ` +
                'to get their schemas. With no arguments it lists every operation name.',
            inputSchema: {
                query: z.string().optional().describe('English keywords, for example "create user"'),
                names: z.array(z.string()).max(MAX_NAMES).optional().describe('Exact operation names'),
            },
            annotations: {
                title: 'Search operations',
                readOnlyHint: true,
                destructiveHint: false,
                openWorldHint: false,
            },
        },
        async ({ query, names }) => {
            if (names?.length) {
                const unknown = names.filter((name) => !byName.has(name));
                return text(
                    JSON.stringify({
                        operations: names.flatMap((name) => {
                            const operation = byName.get(name);
                            return operation ? [full(operation)] : [];
                        }),
                        ...(unknown.length ? { unknown } : {}),
                    }),
                );
            }
            if (!query?.trim()) return text(JSON.stringify({ names: [...byName.keys()] }));
            const found = findOperations(available, query);
            return text(
                JSON.stringify({
                    total: found.length,
                    operations: found
                        .slice(0, MAX_MATCHES)
                        .map((operation, index) =>
                            index < FULL_MATCHES ? full(operation) : brief(operation),
                        ),
                }),
            );
        },
    );

    const registerCall = (kind: OperationDescriptor['kind']) => {
        server.registerTool(
            kind,
            {
                description:
                    (kind === 'read'
                        ? 'Run a Remnawave operation that only reads data. '
                        : 'Run a Remnawave operation that changes data. ') +
                    'Use search first to get the operation name and its input schema.',
                inputSchema: {
                    operation: z.string().describe('Operation name from search'),
                    path: z.record(z.unknown()).optional().describe('Path parameters'),
                    query: z.record(z.unknown()).optional().describe('Query parameters'),
                    body: z.record(z.unknown()).optional().describe('Request body'),
                },
                annotations: {
                    title: kind === 'read' ? 'Read from the panel' : 'Change the panel',
                    readOnlyHint: kind === 'read',
                    destructiveHint: kind === 'write',
                    openWorldHint: false,
                },
            },
            async ({ operation: name, ...input }) => {
                const operation = byName.get(name);
                if (!operation) {
                    return text(`Error: Unknown operation ${name}. Use search to find one.`, true);
                }
                if (operation.kind !== kind) {
                    return text(`Error: Call ${name} with the ${operation.kind} tool.`, true);
                }
                const parsed = z
                    .object(toolShape(operation, components, options))
                    .strict()
                    .safeParse(input);
                if (!parsed.success) {
                    const issues = parsed.error.issues.map(
                        (issue) => `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}`,
                    );
                    return text(`Error: Invalid input for ${name}\n${issues.join('\n')}`, true);
                }
                return callOperation(client, operation, parsed.data as OperationInput, options);
            },
        );
    };
    registerCall('read');
    if (!options.readOnly) registerCall('write');
    return options.readOnly ? 2 : 3;
}
