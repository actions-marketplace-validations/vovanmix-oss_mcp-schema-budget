import type { McpToolDefinition } from './types.js';

/**
 * Minimal structural interface matching `@standard-schema/spec` v1 + JSON Schema v1
 * (`StandardJSONSchemaV1`) so Zod 3.24+/4, Valibot, and ArkType schemas can be converted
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

export function isStandardJsonSchema(schema: unknown): schema is StandardJsonSchemaLike {
  if (typeof schema !== 'object' || schema === null) return false;
  const std = (schema as Record<string, unknown>)['~standard'];
  if (typeof std !== 'object' || std === null) return false;
  const rec = std as Record<string, unknown>;
  return (
    rec['version'] === 1 &&
    typeof rec['jsonSchema'] === 'object' &&
    rec['jsonSchema'] !== null &&
    typeof (rec['jsonSchema'] as Record<string, unknown>)['input'] === 'function'
  );
}

/**
 * Converts a `@standard-schema/spec` JSON-Schema-capable validator or plain JSON Schema object
 * into a normalized `McpToolDefinition`.
 */
export function defineAuditedMcpTool(input: {
  name: string;
  description?: string;
  inputSchema: StandardJsonSchemaLike | Record<string, unknown>;
  target?: 'draft-2020-12' | 'draft-07';
}): McpToolDefinition {
  const target = input.target ?? 'draft-2020-12';
  const resolvedSchema = isStandardJsonSchema(input.inputSchema)
    ? input.inputSchema['~standard'].jsonSchema!.input({ target })
    : input.inputSchema;

  return {
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    inputSchema: resolvedSchema,
  };
}
