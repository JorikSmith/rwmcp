import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z, type ZodTypeAny } from 'zod';
import type { OperationDescriptor, ParameterDescriptor } from './operations.js';
import type { OperationInput, PanelClient } from './panel.js';
import {
    REDACTED_MARK,
    REDACTED_NOTE,
    SECRET_PRODUCERS,
    redactSecrets,
    restoreSecrets,
} from './redact.js';
import { openApiSchema, type ComponentSchemas } from './schema.js';

export interface ToolOptions {
    readOnly: boolean;
    redactSecrets: boolean;
}

const ADDITIVE = /(^|_)(create|clone|add)(_|$)/;

function schemaType(schema: unknown): unknown {
    return (schema as { type?: unknown } | undefined)?.type;
}

function toNumber(value: unknown): unknown {
    return typeof value === 'string' && value.trim() && !Number.isNaN(Number(value))
        ? Number(value)
        : value;
}

function toText(value: unknown): unknown {
    return typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
}

function restoring(schema: ZodTypeAny): ZodTypeAny {
    return z.preprocess((value, context) => {
        try {
            return restoreSecrets(value);
        } catch (error) {
            context.addIssue({ code: z.ZodIssueCode.custom, message: (error as Error).message });
            return z.NEVER;
        }
    }, schema);
}

function hasRequiredFields(schema: unknown, components: ComponentSchemas): boolean {
    const reference = (schema as { $ref?: unknown } | undefined)?.$ref;
    const target = (
        typeof reference === 'string' ? components[reference.split('/').pop() ?? ''] : schema
    ) as { type?: unknown; required?: unknown } | undefined;
    return target?.type !== 'object' || (Array.isArray(target.required) && target.required.length > 0);
}

function parameterObject(
    parameters: readonly ParameterDescriptor[],
    label: string,
    components: ComponentSchemas,
): ZodTypeAny {
    const fields: Record<string, ZodTypeAny> = {};
    for (const parameter of parameters) {
        let schema = openApiSchema(parameter.schema, components);
        const type = schemaType(parameter.schema);
        if (type === 'number' || type === 'integer') schema = z.preprocess(toNumber, schema);
        if (type === 'string') schema = z.preprocess(toText, schema);
        if (parameter.description) schema = schema.describe(parameter.description);
        fields[parameter.name] = parameter.required ? schema : schema.optional();
    }
    const object = z.object(fields);
    return parameters.some((parameter) => parameter.required)
        ? object.describe(label)
        : object.optional().describe(label);
}

export function inputShape(
    operation: OperationDescriptor,
    components: ComponentSchemas,
): Record<string, ZodTypeAny> {
    const shape: Record<string, ZodTypeAny> = {};
    const path = operation.parameters.filter((parameter) => parameter.in === 'path');
    const query = operation.parameters.filter((parameter) => parameter.in === 'query');
    if (path.length) shape.path = parameterObject(path, 'Path parameters', components);
    if (query.length) shape.query = parameterObject(query, 'Query parameters', components);
    if (operation.requestBody) {
        let body = openApiSchema(operation.requestBody.schema, components);
        if (operation.requestBody.description) {
            body = body.describe(operation.requestBody.description);
        }
        shape.body =
            operation.requestBody.required &&
            hasRequiredFields(operation.requestBody.schema, components)
                ? body
                : body.optional();
    }
    return shape;
}

function description(operation: OperationDescriptor): string {
    const parts = [operation.summary ?? 'Remnawave API operation'];
    if (operation.description && operation.description !== operation.summary) {
        parts.push(operation.description);
    }
    parts.push(`${operation.method} ${operation.path}`);
    return parts.join('\n\n');
}

export function text(value: string, isError = false, note?: string) {
    const content = [{ type: 'text' as const, text: value }];
    if (note) content.push({ type: 'text' as const, text: note });
    return { content, ...(isError ? { isError } : {}) };
}

export function isDestructive(operation: OperationDescriptor): boolean {
    return (
        operation.kind === 'write' &&
        (operation.method === 'DELETE' || !ADDITIVE.test(operation.name))
    );
}

export function toolShape(
    operation: OperationDescriptor,
    components: ComponentSchemas,
    options: ToolOptions,
): Record<string, ZodTypeAny> {
    const shape = inputShape(operation, components);
    if (!options.redactSecrets) return shape;
    return Object.fromEntries(
        Object.entries(shape).map(([key, schema]) => [key, restoring(schema)]),
    );
}

export async function callOperation(
    client: PanelClient,
    operation: OperationDescriptor,
    input: OperationInput,
    options: ToolOptions,
) {
    const redact = options.redactSecrets && !SECRET_PRODUCERS.has(operation.name);
    try {
        const result = await client.invoke(operation, input);
        if (result === undefined) return text('Success (no content).');
        const payload = redact ? redactSecrets(result) : result;
        const output = JSON.stringify(payload, null, 2);
        return text(
            output,
            false,
            redact && output.includes(REDACTED_MARK) ? REDACTED_NOTE : undefined,
        );
    } catch (error) {
        return text(
            `Error: ${error instanceof Error ? error.message : 'Remnawave API request failed'}`,
            true,
        );
    }
}

export function registerTools(
    server: McpServer,
    client: PanelClient,
    operations: readonly OperationDescriptor[],
    components: ComponentSchemas,
    options: ToolOptions,
): number {
    let count = 0;
    for (const operation of operations) {
        if (options.readOnly && operation.kind !== 'read') continue;

        server.registerTool(
            operation.name,
            {
                description: description(operation),
                inputSchema: toolShape(operation, components, options),
                annotations: {
                    title: operation.summary,
                    readOnlyHint: operation.kind === 'read',
                    destructiveHint: isDestructive(operation),
                    openWorldHint: false,
                },
            },
            (input: OperationInput) => callOperation(client, operation, input, options),
        );
        count += 1;
    }
    return count;
}
