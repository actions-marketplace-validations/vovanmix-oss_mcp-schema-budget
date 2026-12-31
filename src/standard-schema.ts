import type { McpToolDefinition } from './types.js';

export type StandardJsonSchemaLike = {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly jsonSchema?: {
      readonly input: (options: { target: string }) => Record<string, unknown>;
      readonly output?: (options: { target: string }) => Record<string, unknown>;
    };
  };
} & (Record<string, unknown> | ((...args: never[]) => unknown));

export function isStandardSchemaV1(schema: unknown): boolean {
  if ((typeof schema !== 'object' && typeof schema !== 'function') || schema === null) return false;
  const std = (schema as unknown as Record<string, unknown>)['~standard'];
  if (typeof std !== 'object' || std === null) return false;
  return (std as Record<string, unknown>)['version'] === 1;
}

export function isStandardJsonSchema(schema: unknown): schema is StandardJsonSchemaLike {
  if (!isStandardSchemaV1(schema)) return false;
  const rec = (schema as unknown as Record<string, unknown>)['~standard'] as Record<string, unknown>;
  return (
    typeof rec['jsonSchema'] === 'object' &&
    rec['jsonSchema'] !== null &&
    typeof (rec['jsonSchema'] as Record<string, unknown>)['input'] === 'function'
  );
}

/**
 * Recursively transforms a JSON Schema 2020-12 / draft-07 object tree (such as output from Zod or ArkType)
 * into an OpenAI Strict-compatible schema (`additionalProperties: false`, every property listed in `required`,
 * and optional properties widened to include `"null"`).
 */
export function normalizeSchemaForOpenAiStrict(schema: Record<string, unknown>): Record<string, unknown> {
  const seen = new WeakMap<object, Record<string, unknown>>();

  const visit = (node: Record<string, unknown>): Record<string, unknown> => {
    if (seen.has(node)) return seen.get(node)!;
    const out: Record<string, unknown> = {};
    seen.set(node, out);

    for (const [k, v] of Object.entries(node)) {
      if (k === '$schema') continue;
      if ((k === '$defs' || k === 'definitions') && isPlainRecord(v)) {
        const mappedDefs: Record<string, unknown> = {};
        for (const [dk, dv] of Object.entries(v)) {
          mappedDefs[dk] = isPlainRecord(dv) ? visit(dv) : dv;
        }
        out[k] = mappedDefs;
      } else if ((k === 'items' || k === 'not' || k === 'if' || k === 'then' || k === 'else') && isPlainRecord(v)) {
        out[k] = visit(v);
      } else if ((k === 'anyOf' || k === 'oneOf' || k === 'allOf' || k === 'prefixItems') && Array.isArray(v)) {
        out[k] = v.map((el) => (isPlainRecord(el) ? visit(el) : el));
      } else if (k !== 'properties' && k !== 'required' && k !== 'additionalProperties') {
        out[k] = v;
      }
    }

    const isObj =
      node['type'] === 'object' ||
      (Array.isArray(node['type']) && node['type'].includes('object')) ||
      isPlainRecord(node['properties']);

    if (isObj) {
      const rawProps = isPlainRecord(node['properties']) ? node['properties'] : {};
      const origReq = new Set(
        Array.isArray(node['required']) ? node['required'].filter((x): x is string => typeof x === 'string') : [],
      );
      const nextProps: Record<string, unknown> = {};
      const allKeys = Object.keys(rawProps);
      for (const propKey of allKeys) {
        const rawProp = rawProps[propKey];
        const visitedProp = isPlainRecord(rawProp) ? visit(rawProp) : {};
        if (!origReq.has(propKey)) {
          nextProps[propKey] = makeNullableSchema(visitedProp);
        } else {
          nextProps[propKey] = visitedProp;
        }
      }
      out['properties'] = nextProps;
      out['required'] = allKeys;
      out['additionalProperties'] = false;
    }

    return out;
  };

  return visit(schema);
}

function makeNullableSchema(prop: Record<string, unknown>): Record<string, unknown> {
  const t = prop['type'];
  if (typeof t === 'string') {
    return t === 'null' ? prop : { ...prop, type: [t, 'null'] };
  }
  if (Array.isArray(t)) {
    return t.includes('null') ? prop : { ...prop, type: [...t, 'null'] };
  }
  if (Array.isArray(prop['anyOf'])) {
    const hasNull = prop['anyOf'].some((b) => isPlainRecord(b) && b['type'] === 'null');
    return hasNull ? prop : { ...prop, anyOf: [...prop['anyOf'], { type: 'null' }] };
  }
  return { anyOf: [prop, { type: 'null' }] };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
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
      (((schema as unknown as Record<string, unknown>)['~standard'] as Record<string, unknown>)['vendor'] as
        | string
        | undefined) ?? 'unknown';
    throw new TypeError(
      `Standard Schema v1 validator (vendor "${vendor}") does not implement StandardJSONSchemaV1 (~standard.jsonSchema.input); convert it to JSON Schema before passing to defineAuditedMcpTool.`,
    );
  }
  if (!isPlainRecord(schema)) {
    throw new TypeError(`Expected a JSON Schema plain object or StandardJSONSchemaV1 validator for ${direction}Schema`);
  }
  return schema;
}

export function defineAuditedMcpTool(input: {
  name: string;
  description?: string;
  inputSchema: StandardJsonSchemaLike | Record<string, unknown>;
  outputSchema?: StandardJsonSchemaLike | Record<string, unknown>;
  target?: 'draft-2020-12' | 'draft-07';
  strictOpenAi?: boolean;
}): McpToolDefinition {
  const target = input.target ?? 'draft-2020-12';
  const rawInput = resolveSchemaInput(input.inputSchema, target, 'input');
  const resolvedInput = input.strictOpenAi ? normalizeSchemaForOpenAiStrict(rawInput) : rawInput;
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
