import type { ClientDialect, DialectIssue, McpToolDefinition } from './types.js';

export const ALL_DIALECTS: readonly ClientDialect[] = [
  'mcp-2026-core',
  'anthropic-claude',
  'openai-strict',
  'google-gemini',
];

const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const OPENAI_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function hasJsonType(node: Record<string, unknown>, expected: string): boolean {
  const t = node['type'];
  return t === expected || (Array.isArray(t) && t.includes(expected));
}

function encodeJsonPointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function resolveJsonPointer(root: Record<string, unknown>, pointer: string): Record<string, unknown> | undefined {
  if (pointer === '#') return root;
  if (!pointer.startsWith('#/')) return undefined;
  const parts = pointer
    .slice(2)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  let curr: unknown = root;
  for (const part of parts) {
    if (!isPlainObj(curr) || !Object.hasOwn(curr, part)) {
      return undefined;
    }
    curr = curr[part];
  }
  return isPlainObj(curr) ? curr : undefined;
}

export function validateToolDialects(
  tool: McpToolDefinition,
  dialects: readonly ClientDialect[] = ALL_DIALECTS,
  requireDescriptions = true,
): DialectIssue[] {
  const issues: DialectIssue[] = [];
  const enabled = new Set(dialects);

  if (enabled.has('mcp-2026-core')) {
    if (!MCP_TOOL_NAME_RE.test(tool.name)) {
      issues.push({
        ruleId: 'MSB001',
        dialect: 'mcp-2026-core',
        severity: 'error',
        toolName: tool.name,
        schemaPath: '/name',
        message: `Tool name "${tool.name}" must match /^[A-Za-z0-9_.-]{1,128}$/ per MCP specification`,
      });
    }

    if (requireDescriptions && (!tool.description || tool.description.trim().length === 0)) {
      issues.push({
        ruleId: 'MSB002',
        dialect: 'mcp-2026-core',
        severity: 'warning',
        toolName: tool.name,
        schemaPath: '/description',
        message: `Tool "${tool.name}" has an empty description, degrading tool selection accuracy`,
      });
    }
  }

  if (enabled.has('openai-strict') && !OPENAI_TOOL_NAME_RE.test(tool.name)) {
    issues.push({
      ruleId: 'MSB304',
      dialect: 'openai-strict',
      severity: 'error',
      toolName: tool.name,
      schemaPath: '/name',
      message: `OpenAI function names must match /^[A-Za-z0-9_-]{1,64}$/ (found "${tool.name}")`,
    });
  }

  const root = tool.inputSchema;
  if (!isPlainObj(root)) {
    issues.push({
      ruleId: 'MSB003',
      dialect: 'mcp-2026-core',
      severity: 'error',
      toolName: tool.name,
      schemaPath: '/inputSchema',
      message: 'inputSchema must be a JSON object',
    });
    return issues;
  }

  if (enabled.has('mcp-2026-core') && root['type'] !== 'object') {
    issues.push({
      ruleId: 'MSB004',
      dialect: 'mcp-2026-core',
      severity: 'error',
      toolName: tool.name,
      schemaPath: '/inputSchema/type',
      message: `MCP root inputSchema.type must be "object" (found ${JSON.stringify(root['type'])})`,
    });
  }

  if (enabled.has('anthropic-claude') || enabled.has('openai-strict')) {
    for (const rootComb of ['oneOf', 'anyOf', 'allOf'] as const) {
      if (root[rootComb] !== undefined) {
        const dialect: ClientDialect = enabled.has('anthropic-claude') ? 'anthropic-claude' : 'openai-strict';
        issues.push({
          ruleId: 'MSB005',
          dialect,
          severity: 'error',
          toolName: tool.name,
          schemaPath: `/inputSchema/${rootComb}`,
          message: `Root-level "${rootComb}" on inputSchema is rejected by strict Claude and OpenAI function-calling parsers`,
        });
      }
    }
  }

  const validateSchemaTree = (
    schemaRoot: Record<string, unknown>,
    rootPath: '/inputSchema' | '/outputSchema',
    enforceDescriptionChecks: boolean,
  ): void => {
    const defs = collectLocalDefinitions(schemaRoot);
    const visitingRefs = new Set<string>();
    const activeObjects = new WeakSet<object>();

    const walk = (node: Record<string, unknown>, path: string, depth: number): void => {
      if (activeObjects.has(node)) {
        issues.push({
          ruleId: 'MSB104',
          dialect: 'mcp-2026-core',
          severity: 'error',
          toolName: tool.name,
          schemaPath: path,
          message: 'Direct circular JavaScript object reference in schema',
        });
        return;
      }
      activeObjects.add(node);

      try {
        // 1. $ref resolution and cycle detection (supports '#' root pointer and RFC 6901 ~0/~1 escaping)
        if (typeof node['$ref'] === 'string') {
          const ref = node['$ref'];
          const isLocalPointer = ref === '#' || ref.startsWith('#/');
          if (!isLocalPointer) {
            if (enabled.has('google-gemini') || enabled.has('mcp-2026-core')) {
              issues.push({
                ruleId: 'MSB101',
                dialect: enabled.has('google-gemini') ? 'google-gemini' : 'mcp-2026-core',
                severity: 'error',
                toolName: tool.name,
                schemaPath: `${path}/$ref`,
                message: `External $ref "${ref}" is unsupported by LLM tool parsers; inline all definitions`,
              });
            }
            return;
          }

          if (enabled.has('google-gemini')) {
            issues.push({
              ruleId: 'MSB102',
              dialect: 'google-gemini',
              severity: 'error',
              toolName: tool.name,
              schemaPath: `${path}/$ref`,
              message: `Gemini functionDeclarations.parameters rejects $ref ("${ref}"); inline definitions before registration`,
            });
          }

          const target = defs.get(ref) ?? resolveJsonPointer(schemaRoot, ref);
          if (!target) {
            if (enabled.has('mcp-2026-core')) {
              issues.push({
                ruleId: 'MSB103',
                dialect: 'mcp-2026-core',
                severity: 'error',
                toolName: tool.name,
                schemaPath: `${path}/$ref`,
                message: `Unresolved JSON Pointer $ref "${ref}"`,
              });
            }
            return;
          }

          if (visitingRefs.has(ref) || activeObjects.has(target)) {
            issues.push({
              ruleId: 'MSB104',
              dialect: 'mcp-2026-core',
              severity: 'error',
              toolName: tool.name,
              schemaPath: `${path}/$ref`,
              message: `Cyclic/recursive $ref "${ref}" causes schema rejection in OpenAI Strict, Gemini, and Claude tool compilers`,
            });
            return;
          }

          visitingRefs.add(ref);
          walk(target, `${path}->$ref`, depth + 1);
          visitingRefs.delete(ref);
        }

        // 2. Gemini unsupported keywords
        if (enabled.has('google-gemini')) {
          if (node['patternProperties'] !== undefined) {
            issues.push({
              ruleId: 'MSB201',
              dialect: 'google-gemini',
              severity: 'error',
              toolName: tool.name,
              schemaPath: `${path}/patternProperties`,
              message: 'Gemini tool declarations reject "patternProperties"',
            });
          }
          if (Array.isArray(node['enum']) && node['enum'].length === 0) {
            issues.push({
              ruleId: 'MSB202',
              dialect: 'google-gemini',
              severity: 'error',
              toolName: tool.name,
              schemaPath: `${path}/enum`,
              message: 'Empty "enum" array is invalid in Gemini and OpenAI tool schemas',
            });
          }
          if (isPlainObj(node['additionalProperties']) || node['additionalProperties'] === true) {
            issues.push({
              ruleId: 'MSB203',
              dialect: 'google-gemini',
              severity: 'error',
              toolName: tool.name,
              schemaPath: `${path}/additionalProperties`,
              message: 'Gemini tool schemas reject open or map-typed "additionalProperties" schemas',
            });
          }
        }

        if (enabled.has('openai-strict') && node['oneOf'] !== undefined) {
          issues.push({
            ruleId: 'MSB303',
            dialect: 'openai-strict',
            severity: 'error',
            toolName: tool.name,
            schemaPath: `${path}/oneOf`,
            message: 'OpenAI strict structured outputs reject "oneOf" (use "anyOf" instead)',
          });
        }

        // 3. Object strictness checks (including nullable object types `type: ["object", "null"]`)
        const isObjectNode = hasJsonType(node, 'object') || isPlainObj(node['properties']);
        if (isObjectNode) {
          const props = isPlainObj(node['properties']) ? node['properties'] : {};
          const propNames = Object.keys(props);
          const reqList = Array.isArray(node['required'])
            ? node['required'].filter((x): x is string => typeof x === 'string')
            : [];
          const reqSet = new Set(reqList);

          if (enabled.has('mcp-2026-core')) {
            for (const r of reqList) {
              if (!Object.hasOwn(props, r)) {
                issues.push({
                  ruleId: 'MSB006',
                  dialect: 'mcp-2026-core',
                  severity: 'error',
                  toolName: tool.name,
                  schemaPath: `${path}/required`,
                  message: `Required property "${r}" is not declared in properties`,
                });
              }
            }
          }

          if (enabled.has('openai-strict')) {
            if (node['additionalProperties'] !== false) {
              issues.push({
                ruleId: 'MSB301',
                dialect: 'openai-strict',
                severity: 'error',
                toolName: tool.name,
                schemaPath: `${path}/additionalProperties`,
                message: 'OpenAI strict tool schemas require "additionalProperties: false" on every object node',
              });
            }
            const missingFromRequired = propNames.filter((p) => !reqSet.has(p));
            if (missingFromRequired.length > 0) {
              issues.push({
                ruleId: 'MSB302',
                dialect: 'openai-strict',
                severity: 'error',
                toolName: tool.name,
                schemaPath: `${path}/required`,
                message: `OpenAI strict mode requires all properties in "required" (use nullable type for optional fields: ${missingFromRequired.join(', ')})`,
              });
            }
          }

          for (const [propName, propSchema] of Object.entries(props)) {
            if (isPlainObj(propSchema)) {
              if (
                enforceDescriptionChecks &&
                requireDescriptions &&
                enabled.has('mcp-2026-core') &&
                propSchema['$ref'] === undefined &&
                (typeof propSchema['description'] !== 'string' || propSchema['description'].trim().length === 0)
              ) {
                issues.push({
                  ruleId: 'MSB007',
                  dialect: 'mcp-2026-core',
                  severity: 'warning',
                  toolName: tool.name,
                  schemaPath: `${path}/properties/${propName}`,
                  message: `Property "${propName}" is missing a description`,
                });
              }
              walk(propSchema, `${path}/properties/${propName}`, depth + 1);
            }
          }
        }

        // 4. Array items & prefixItems checks (including nullable arrays `type: ["array", "null"]`)
        if (hasJsonType(node, 'array')) {
          const hasItems = node['items'] !== undefined;
          const hasPrefixItems = Array.isArray(node['prefixItems']) && node['prefixItems'].length > 0;
          if (!hasItems && !hasPrefixItems) {
            issues.push({
              ruleId: 'MSB008',
              dialect: 'mcp-2026-core',
              severity: 'error',
              toolName: tool.name,
              schemaPath: `${path}/items`,
              message: 'Array schema is missing "items" (or non-empty "prefixItems"), which fails OpenAI and Gemini function compilers',
            });
          }
          if (isPlainObj(node['items'])) {
            walk(node['items'], `${path}/items`, depth + 1);
          }
          if (Array.isArray(node['prefixItems'])) {
            (node['prefixItems'] as unknown[]).forEach((itemSchema, idx) => {
              if (isPlainObj(itemSchema)) {
                walk(itemSchema, `${path}/prefixItems/${idx}`, depth + 1);
              }
            });
          }
        }

        // 5. Combinator branches
        for (const comb of ['anyOf', 'oneOf', 'allOf'] as const) {
          if (Array.isArray(node[comb])) {
            if (enabled.has('anthropic-claude') && depth > 5) {
              issues.push({
                ruleId: 'MSB401',
                dialect: 'anthropic-claude',
                severity: 'warning',
                toolName: tool.name,
                schemaPath: `${path}/${comb}`,
                message: `Deeply nested "${comb}" at depth ${depth} slows grammar compilation and increases hallucinated tool arguments`,
              });
            }
            (node[comb] as unknown[]).forEach((branch, idx) => {
              if (isPlainObj(branch)) {
                walk(branch, `${path}/${comb}/${idx}`, depth + 1);
              }
            });
          }
        }
      } finally {
        activeObjects.delete(node);
      }
    };

    walk(schemaRoot, rootPath, 1);
  };

  validateSchemaTree(root, '/inputSchema', true);

  if (tool.outputSchema !== undefined) {
    if (!isPlainObj(tool.outputSchema)) {
      issues.push({
        ruleId: 'MSB009',
        dialect: 'mcp-2026-core',
        severity: 'error',
        toolName: tool.name,
        schemaPath: '/outputSchema',
        message: 'outputSchema must be a JSON object when present',
      });
    } else {
      validateSchemaTree(tool.outputSchema, '/outputSchema', false);
    }
  }

  return issues;
}

function collectLocalDefinitions(root: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  map.set('#', root);
  for (const containerKey of ['$defs', 'definitions'] as const) {
    const block = root[containerKey];
    if (isPlainObj(block)) {
      for (const [name, schema] of Object.entries(block)) {
        if (isPlainObj(schema)) {
          map.set(`#/${containerKey}/${encodeJsonPointerToken(name)}`, schema);
        }
      }
    }
  }
  return map;
}

function isPlainObj(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}
