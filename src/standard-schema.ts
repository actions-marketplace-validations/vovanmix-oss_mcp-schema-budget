import type { McpToolDefinition } from './types.js';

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
    if (direction === 'output') {
      if (typeof js.output !== 'function') {
        throw new TypeError(
          `StandardJSONSchemaV1 validator (vendor "${schema['~standard'].vendor}") does not implement ~standard.jsonSchema.output for outputSchema conversion.`,
        );
      }
      return js.output({ target });
    }
    return js.input({ target });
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
