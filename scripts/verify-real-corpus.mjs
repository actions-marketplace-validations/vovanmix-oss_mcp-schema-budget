import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { checkSchemaBudget, createBudgetLockfile } from '../dist/index.js';

const domains = ['issues', 'pulls', 'commits', 'releases', 'workflows', 'branches'];
const actions = ['list', 'get', 'create', 'update'];

function buildTools(allRequired) {
  const out = [];
  for (const d of domains) {
    for (const a of actions) {
      out.push({
        name: `${d}_${a}`,
        description: `${a.toUpperCase()} repository ${d} with pagination, filtering, and strict field projection.`,
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: allRequired ? ['owner', 'repo', 'limit', 'labels'] : ['owner', 'repo'],
          properties: {
            owner: { type: 'string', description: 'Repository organization or user login' },
            repo: { type: 'string', description: 'Repository slug without .git suffix' },
            limit: { type: 'integer', description: 'Maximum records to return (1..100)' },
            labels: {
              type: 'array',
              description: 'Filter labels',
              items: { type: 'string', description: 'Single label tag' },
            },
          },
        },
      });
    }
  }
  return out;
}

const t0 = performance.now();
// 1. Verify OpenAI Strict catches optional properties omitted from `required`
const leakyReport = checkSchemaBudget(buildTools(false), {
  targetDialects: ['mcp-2026-core', 'anthropic-claude', 'openai-strict', 'google-gemini'],
});
assert.equal(leakyReport.passed, false);
assert.ok(leakyReport.dialectIssues.length >= 24);

// 2. Verify cross-client compliant 24-tool server passes all 4 dialects & lockfile budget
const cleanTools = buildTools(true);
const lock = createBudgetLockfile(cleanTools);
const report = checkSchemaBudget(
  cleanTools,
  {
    maxTotalTokens: 12_000,
    maxToolTokens: 600,
    maxGrowthPercent: 10,
    targetDialects: ['mcp-2026-core', 'anthropic-claude', 'openai-strict', 'google-gemini'],
  },
  lock,
);
const elapsed = (performance.now() - t0).toFixed(2);
assert.equal(report.passed, true);
assert.equal(report.toolCount, 24);
assert.equal(report.dialectIssues.length, 0);
assert.ok(report.diff, 'Expected baseline lockfile diff to be evaluated');
assert.equal(report.diff.deltaTokens, 0);
console.log(
  `Audited 24-tool MCP server (${report.totalTokens} prompt tokens) across 4 LLM dialects (caught ${leakyReport.dialectIssues.length} OpenAI-Strict incompatibilities on un-hardened schemas, 0 on compliant schemas) in ${elapsed} ms.`,
);
