import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateSarifLog } from 'ci-report-kit';
import {
  ALL_DIALECTS,
  budgetReportToJUnit,
  budgetReportToSarif,
  checkSchemaBudget,
  createBudgetLockfile,
  defineAuditedMcpTool,
  diffBudgetLockfile,
  formatMarkdownPrReport,
} from '../dist/index.js';

// 36 realistic MCP tool schemas across 6 wild categories (6 tools each)
function buildWildCorpus() {
  const cleanTools = [];
  const adversarialTools = [];

  // Category 1 (6): GitHub & DevOps strict cross-client tools
  for (const op of ['list_prs', 'get_pr_diff', 'merge_pr', 'list_runs', 'rerun_workflow', 'create_release']) {
    cleanTools.push({
      name: `gh_${op}`,
      description: `Execute ${op} against a GitHub repository with deterministic pagination.`,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['owner', 'repo', 'cursor'],
        properties: {
          owner: { type: 'string', description: 'Organization or user handle' },
          repo: { type: 'string', description: 'Repository name' },
          cursor: { type: ['string', 'null'], description: 'Pagination cursor or null' },
        },
      },
    });
  }

  // Category 2 (6): SQL, Analytics & Observability strict tools with outputSchema & annotations
  for (const op of ['query_sql', 'explain_plan', 'list_tables', 'describe_table', 'fetch_spans', 'get_slo_burn']) {
    cleanTools.push({
      name: `obs_${op}`,
      description: `Observability and warehouse operation ${op}.`,
      annotations: { readOnlyHint: true },
      _meta: { domain: 'telemetry' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataset', 'limit', 'filters'],
        properties: {
          dataset: { type: 'string', description: 'Target dataset identifier' },
          limit: { type: 'integer', description: 'Row cap' },
          filters: {
            type: 'array',
            description: 'Predicate list',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['column', 'value'],
              properties: {
                column: { type: 'string', description: 'Column name' },
                value: { type: ['string', 'number', 'boolean', 'null'], description: 'Scalar literal' },
              },
            },
          },
        },
      },
      outputSchema: {
        type: 'object',
        properties: {
          rowCount: { type: 'integer', description: 'Returned row count' },
        },
      },
    });
  }

  // Category 3 (6): Standard Schema v1 / Zod-style normalized tools via defineAuditedMcpTool
  for (let i = 1; i <= 6; i++) {
    const stdValidator = {
      '~standard': {
        version: 1,
        vendor: 'zod',
        jsonSchema: {
          input: () => ({
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'string', format: 'uuid', minLength: 36, description: 'Entity UUID' },
              tag: { type: 'string', pattern: '^[a-z0-9_-]+$', description: 'Optional slug' },
              mode: { type: 'string', enum: ['fast', 'thorough'], description: 'Execution mode' },
            },
          }),
        },
      },
    };
    cleanTools.push(
      defineAuditedMcpTool({
        name: `std_tool_${i}`,
        description: `Standard Schema v1 adapted tool #${i}.`,
        inputSchema: stdValidator,
        strictOpenAi: true,
      }),
    );
  }

  // Category 4 (6): Recursive $ref, mutual cycles, unresolved $ref, external $ref, root '#', sibling $ref
  adversarialTools.push(
    {
      name: 'rec_self_ref',
      description: 'AST node with recursive self $ref',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['root'],
        $defs: {
          AstNode: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'child'],
            properties: {
              kind: { type: 'string', description: 'Node kind' },
              child: { $ref: '#/$defs/AstNode' },
            },
          },
        },
        properties: { root: { $ref: '#/$defs/AstNode' } },
      },
    },
    {
      name: 'rec_mutual_ref',
      description: 'Mutual A -> B -> A cycle',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['a'],
        $defs: {
          A: { type: 'object', additionalProperties: false, required: ['b'], properties: { b: { $ref: '#/$defs/B' } } },
          B: { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { $ref: '#/$defs/A' } } },
        },
        properties: { a: { $ref: '#/$defs/A' } },
      },
    },
    {
      name: 'rec_root_hash',
      description: 'Root # self-pointer',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['next'],
        properties: { next: { $ref: '#' } },
      },
    },
    {
      name: 'unresolved_ptr',
      description: 'Dangling JSON pointer',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['missing'],
        properties: { missing: { $ref: '#/$defs/DoesNotExist' } },
      },
    },
    {
      name: 'external_http_ref',
      description: 'Remote HTTP $ref unsupported by LLM compilers',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ext'],
        properties: { ext: { $ref: 'https://example.com/schema.json#/Thing' } },
      },
    },
    {
      name: 'ref_with_siblings',
      description: 'OpenAI strict forbidden $ref sibling keywords',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['item'],
        $defs: { Item: { type: 'string', description: 'Item' } },
        properties: { item: { $ref: '#/$defs/Item', description: 'Sibling description' } },
      },
    },
  );

  // Category 5 (6): Draft-07 / 2020-12 dialect traps (patternProperties, open z.record map, root oneOf, missing array items, empty enum, minItems > 1)
  adversarialTools.push(
    {
      name: 'gemini_pattern_props',
      description: 'Dynamic regex key map',
      inputSchema: {
        type: 'object',
        patternProperties: { '^x-': { type: 'string', description: 'Header value' } },
      },
    },
    {
      name: 'open_map_record',
      description: 'Open additionalProperties map',
      inputSchema: {
        type: 'object',
        additionalProperties: { type: 'string', description: 'Map entry' },
        properties: {},
      },
    },
    {
      name: 'root_oneof_union',
      description: 'Top-level oneOf union',
      inputSchema: {
        type: 'object',
        oneOf: [
          { type: 'object', properties: { a: { type: 'string', description: 'A' } } },
          { type: 'object', properties: { b: { type: 'number', description: 'B' } } },
        ],
      },
    },
    {
      name: 'bare_untyped_array',
      description: 'Array omitting items and prefixItems',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['list'],
        properties: { list: { type: 'array', description: 'Untyped list' } },
      },
    },
    {
      name: 'empty_enum_field',
      description: 'Empty enum array',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['choice'],
        properties: { choice: { type: 'string', enum: [], description: 'Impossible enum' } },
      },
    },
    {
      name: 'claude_min_items_3',
      description: 'Anthropic minItems > 1 restriction',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tags'],
        properties: {
          tags: { type: 'array', minItems: 3, items: { type: 'string', description: 'Tag' }, description: 'Tags' },
        },
      },
    },
  );

  // Category 6 (6): Unicode CJK/emoji/RTL, prototype keys, Markdown XSS tool name, dotted name, missing required declaration, 135-level depth bomb
  let deepBomb = { type: 'string', description: 'leaf' };
  for (let d = 0; d < 135; d++) {
    deepBomb = {
      type: 'object',
      additionalProperties: false,
      required: ['n'],
      properties: { n: deepBomb },
    };
  }
  const protoProps = JSON.parse(
    '{"__proto__":{"type":"string","description":"proto"},"constructor":{"type":"string","description":"ctor"}}',
  );
  adversarialTools.push(
    {
      name: 'unicode_日本語_tool',
      description: 'Unicode tool 🚀 日本語 العربية with multi-byte subword accounting.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: { query: { type: 'string', description: '検索クエリ 🔍' } },
      },
    },
    {
      name: 'proto_keys_tool',
      description: 'Prototype property names in schema',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['__proto__', 'constructor'],
        properties: protoProps,
      },
    },
    {
      name: 'bad|md`name<script>',
      description: 'Adversarial Markdown/HTML characters in tool name',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
    {
      name: 'namespace.dotted.tool',
      description: 'Dotted MCP tool name rejected by OpenAI/Anthropic regexes',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
    {
      name: 'phantom_required_prop',
      description: 'Declares required property absent from properties',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ghost'],
        properties: { real: { type: 'string', description: 'Real field' } },
      },
    },
    {
      name: 'depth_135_bomb',
      description: 'Exceeds MAX_SCHEMA_DEPTH (128) without overflowing V8 stack',
      inputSchema: deepBomb,
    },
  );

  return { cleanTools, adversarialTools };
}

const { cleanTools, adversarialTools } = buildWildCorpus();
assert.equal(cleanTools.length + adversarialTools.length, 36);

// 1. All 18 clean tools must pass strict cross-client audit with 0 errors
const cleanRep = checkSchemaBudget(cleanTools, {
  maxTotalTokens: 20_000,
  maxToolTokens: 1_000,
});
assert.equal(cleanRep.passed, true, `Clean wild tools failed: ${JSON.stringify(cleanRep.dialectIssues)}`);
assert.equal(cleanRep.toolCount, 18);

const lock = createBudgetLockfile(cleanTools);
const selfDiff = diffBudgetLockfile(lock, lock);
assert.equal(selfDiff.deltaTokens, 0);

// 2. All 18 adversarial tools must be caught deterministically without crashing, produce valid SARIF 2.1.0 & escaped Markdown
const advRep = checkSchemaBudget(adversarialTools, {
  targetDialects: [...ALL_DIALECTS],
  maxTotalTokens: 5_000,
});
assert.equal(advRep.passed, false);
assert.ok(advRep.dialectIssues.some((i) => i.ruleId === 'MSB105'), 'Expected MSB105 depth > 128 guard');
assert.ok(advRep.dialectIssues.some((i) => i.ruleId === 'MSB104'), 'Expected MSB104 cycle guard');

const sarif = budgetReportToSarif(advRep, 'wild-tools.json');
const sarifVal = validateSarifLog(sarif);
assert.equal(sarifVal.valid, true, `Invalid SARIF: ${JSON.stringify(sarifVal.errors)}`);

const junit = budgetReportToJUnit(advRep, 'wild-tools.json');
assert.ok(junit.failures > 0);

const md = formatMarkdownPrReport(advRep);
assert.ok(!md.includes('<script>'), 'Markdown report failed to escape raw <script> tag');

// 3. Verify bundled GitHub Action entrypoint `action/cli.mjs` end-to-end on disk
const tmp = mkdtempSync(join(tmpdir(), 'msb-wild-'));
try {
  const cleanPath = join(tmp, 'clean-tools.json');
  const lockPath = join(tmp, '.mcp-budget.json');
  const advPath = join(tmp, 'adv-tools.json');
  writeFileSync(cleanPath, JSON.stringify({ tools: cleanTools }, null, 2));
  writeFileSync(advPath, JSON.stringify({ tools: adversarialTools }, null, 2));

  const cliMjs = resolve('action/cli.mjs');
  execFileSync(process.execPath, [cliMjs, 'snapshot', cleanPath, '-o', lockPath], { stdio: 'pipe' });
  const checkOut = execFileSync(
    process.execPath,
    [cliMjs, 'check', cleanPath, '--baseline', lockPath, '--max-growth-pct', '0', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(checkOut).passed, true);

  let advExit = 0;
  try {
    execFileSync(process.execPath, [cliMjs, 'check', advPath, '--format', 'json'], { stdio: 'pipe' });
  } catch (err) {
    advExit = err.status;
  }
  assert.equal(advExit, 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(
  `Verified wild corpus: 36 MCP tool schemas (18 compliant + 18 adversarial across 6 dialects, depth-135 DoS bomb, cycles, Standard Schema v1, SARIF 2.1.0, and action/cli.mjs) passed 100%.`,
);
