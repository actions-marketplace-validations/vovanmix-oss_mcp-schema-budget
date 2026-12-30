import { validateSarifLog } from 'ci-report-kit';
import { describe, expect, it } from 'vitest';
import {
  budgetReportToSarif,
  checkSchemaBudget,
  createBudgetLockfile,
  defineAuditedMcpTool,
  extractToolsFromPayload,
  formatMarkdownPrReport,
  type McpToolDefinition,
} from '../src/index.js';

describe('mcp-schema-budget — cross-client dialect validation & token budgets', () => {
  it('catches recursive $ref cycles, root oneOf, missing array items, and Gemini patternProperties', () => {
    const brokenTools: McpToolDefinition[] = [
      {
        name: 'bad.tool.name!',
        description: '',
        inputSchema: {
          type: 'object',
          oneOf: [{ required: ['a'] }, { required: ['b'] }],
          $defs: {
            Node: {
              type: 'object',
              properties: {
                child: { $ref: '#/$defs/Node' },
              },
            },
          },
          properties: {
            tree: { $ref: '#/$defs/Node' },
            tags: { type: 'array' },
            dynamicMap: {
              type: 'object',
              patternProperties: { '^x-': { type: 'string' } },
            },
          },
        },
      },
    ];

    const report = checkSchemaBudget(brokenTools);
    expect(report.passed).toBe(false);
    const ruleIds = report.dialectIssues.map((i) => i.ruleId);
    expect(ruleIds).toContain('MSB001'); // invalid name
    expect(ruleIds).toContain('MSB005'); // root oneOf
    expect(ruleIds).toContain('MSB104'); // cyclic $ref
    expect(ruleIds).toContain('MSB008'); // array missing items
    expect(ruleIds).toContain('MSB201'); // Gemini patternProperties

    const sarif = budgetReportToSarif(report);
    expect(validateSarifLog(sarif).valid).toBe(true);
  });

  it('tracks deterministic lockfile token deltas, enforces growth caps, and supports Standard Schema v1', () => {
    const v1Tool = defineAuditedMcpTool({
      name: 'search_issues',
      description: 'Search repository issues by state and query string.',
      inputSchema: {
        '~standard': {
          version: 1,
          vendor: 'valibot-mock',
          jsonSchema: {
            input: () => ({
              type: 'object',
              additionalProperties: false,
              required: ['query', 'state'],
              properties: {
                query: { type: 'string', description: 'Search query keywords' },
                state: { type: 'string', enum: ['open', 'closed'], description: 'Issue state filter' },
              },
            }),
          },
        },
      },
    });

    const baseline = createBudgetLockfile([v1Tool]);
    expect(baseline.totalTokens).toBeGreaterThan(25);

    const bloatedPayload = {
      result: {
        tools: [
          v1Tool,
          {
            name: 'bloated_admin_tool',
            description: ' '.repeat(10) + 'Massive tool description '.repeat(30),
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['payload'],
              properties: {
                payload: { type: 'string', description: 'Payload data '.repeat(25) },
              },
            },
          },
        ],
      },
    };

    const extracted = extractToolsFromPayload(bloatedPayload);
    const check = checkSchemaBudget(extracted, { maxGrowthPercent: 15, maxTotalTokens: baseline.totalTokens + 20 }, baseline);
    expect(check.passed).toBe(false);
    expect(check.diff?.deltaTokens).toBeGreaterThan(100);
    expect(check.budgetViolations.map((v) => v.ruleId)).toContain('MSB502');
    expect(check.budgetViolations.map((v) => v.ruleId)).toContain('MSB506');

    const md = formatMarkdownPrReport(check);
    expect(md).toContain('MCP Schema & Token Budget Report — FAILED');
    expect(md).toContain('`bloated_admin_tool`');
  });
});
