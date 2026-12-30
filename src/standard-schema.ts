import type { McpToolDefinition } from './types.js';

/**
 * Minimal structural interface matching `@standard-schema/spec` v1.1+ JSON Schema
 * (`StandardJSONSchemaV1`) so Zod v4, Valibot, and ArkType schemas can be converted
 * without pulling runtime peer dependencies.
 */
export interface StandardJsonSchemaLike {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly jsonSchema?: {
      readonly input: (options: { target: string }) => Record<string, unknown>;
      readonly output?: (options: { target: string }) => Record<string, unknown>;
    };
  };
}

export function isStandardSchemaV1(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null) return false;
  const std = (schema as Record<string, unknown>)['~standard'];
  if (typeof std !== 'object' || std === null) return false;
  return (std as Record<string, unknown>)['version'] === 1;
}

export function isStandardJsonSchema(schema: unknown): schema is StandardJsonSchemaLike {
  if (!isStandardSchemaV1(schema)) return false;
  const rec = (schema as Record<string, unknown>)['~standard'] as Record<string, unknown>;
  return (
    typeof rec['jsonSchema'] === 'object' &&
    rec['jsonSchema'] !== null &&
    typeof (rec['jsonSchema'] as Record<string, unknown>)['input'] === 'function'
  );
}

function resolveSchemaInput(
  schema: StandardJsonSchemaLike | Record<string, unknown>,
  target: 'draft-2020-12' | 'draft-07',
  direction: 'input' | 'output',
): Record<string, unknown> {
  if (isStandardJsonSchema(schema)) {
    const js = schema['~standard'].jsonSchema!;
    const fn = direction === 'output' && typeof js.output === 'function' ? js.output : js.input;
    return fn({ target });
  }
  if (isStandardSchemaV1(schema)) {
    const vendor =
      (((schema as Record<string, unknown>)['~standard'] as Record<string, unknown>)['vendor'] as string | undefined) ??
      'unknown';
    throw new TypeError(
      `Standard Schema v1 validator (vendor "${vendor}") does not implement StandardJSONSchemaV1 (~standard.jsonSchema.input); convert it to JSON Schema before passing to defineAuditedMcpTool.`,
    );
  }
  return schema;
}

/**
 * Converts a `@standard-schema/spec` JSON-Schema-capable validator or plain JSON Schema object
 * into a normalized `McpToolDefinition`. Throws a `TypeError` if given a `StandardSchemaV1`-only
 * validator lacking `~standard.jsonSchema.input`.
 */
export function defineAuditedMcpTool(input: {
  name: string;
  description?: string;
  inputSchema: StandardJsonSchemaLike | Record<string, unknown>;
  outputSchema?: StandardJsonSchemaLike | Record<string, unknown>;
  target?: 'draft-2020-12' | 'draft-07';
}): McpToolDefinition {
  const target = input.target ?? 'draft-2020-12';
  const resolvedInput = resolveSchemaInput(input.inputSchema, target, 'input');
  const resolvedOutput = input.outputSchema
    ? resolveSchemaInput(input.outputSchema, target, 'output')
    : undefined;

  return {
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    inputSchema: resolvedInput,
    ...(resolvedOutput !== undefined ? { outputSchema: resolvedOutput } : {}),
  };
}
