import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { validateSarifLog } from 'ci-report-kit';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  ALL_DIALECTS,
  budgetReportToJUnit,
  budgetReportToSarif,
  canonicalJsonStringify,
  checkSchemaBudget,
  createBudgetLockfile,
  defineAuditedMcpTool,
  diffBudgetLockfile,
  estimateJsonSchemaTokens,
  estimateTextTokens,
  extractToolsFromPayload,
  formatMarkdownPrReport,
  introspectHttpMcpTools,
  introspectStdioMcpTools,
  isStandardJsonSchema,
  isStandardSchemaV1,
  MCP_SCHEMA_BUDGET_VERSION,
  measureSchemaStats,
  measureToolTokens,
  normalizeSchemaForOpenAiStrict,
  validateBudgetLockfile,
  validateToolDialects,
} from '../src/index.js';

function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  return runCli(argv).then(
    (code) => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      return { code, stdout, stderr };
    },
    (err) => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      throw err;
    },
  );
}

function permuteObjectKeys(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(permuteObjectKeys);
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).reverse()) {
      Object.defineProperty(out, k, {
        value: permuteObjectKeys(rec[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return val;
}

describe('mcp-schema-budget — L3 @modelcontextprotocol/sdk interop, fast-check fuzzing & 12-bug regression suite', () => {
  it('fuzzes key-order invariance, budget monotonicity, and prototype-key own-property safety (150 runs)', () => {
    const schemaArb = fc.dictionary(
      fc.constantFrom('alpha', 'beta', 'gamma', '__proto__', 'constructor', 'toString', 'valueOf'),
      fc.record({
        type: fc.constantFrom('string', 'number', 'integer', 'boolean'),
        description: fc.string({ minLength: 1, maxLength: 32 }),
      }),
      { minKeys: 1, maxKeys: 5 },
    );

    fc.assert(
      fc.property(schemaArb, fc.integer({ min: 10, max: 2000 }), fc.integer({ min: 1, max: 500 }), (props, baseLimit, bonus) => {
        const schemaA: Record<string, unknown> = {
          type: 'object',
          additionalProperties: false,
          required: Object.keys(props),
          properties: props,
        };
        const schemaB = permuteObjectKeys(schemaA) as Record<string, unknown>;

        // 1. Key-order invariance
        expect(canonicalJsonStringify(schemaA)).toBe(canonicalJsonStringify(schemaB));
        const lockA = createBudgetLockfile([{ name: 't1', description: 'desc', inputSchema: schemaA }]);
        const lockB = createBudgetLockfile([{ name: 't1', description: 'desc', inputSchema: schemaB }]);
        expect(lockA.tools['t1']?.schemaHash).toBe(lockB.tools['t1']?.schemaHash);

        // 2. Prototype-key safety in normalizeSchemaForOpenAiStrict
        const partialReqSchema: Record<string, unknown> = {
          type: 'object',
          required: Object.keys(props).slice(0, 1),
          properties: props,
        };
        const normalized = normalizeSchemaForOpenAiStrict(partialReqSchema);
        const normProps = normalized['properties'] as Record<string, unknown>;
        expect(Object.getPrototypeOf(normProps)).toBe(Object.prototype);
        for (const k of Object.keys(props)) {
          expect(Object.hasOwn(normProps, k)).toBe(true);
        }

        // 3. Budget monotonicity: looser limits never fail when tighter limits pass
        const tight = checkSchemaBudget(
          [{ name: 't1', description: 'desc', inputSchema: schemaA }],
          { maxTotalTokens: baseLimit, maxToolTokens: baseLimit },
        );
        const loose = checkSchemaBudget(
          [{ name: 't1', description: 'desc', inputSchema: schemaA }],
          { maxTotalTokens: baseLimit + bonus, maxToolTokens: baseLimit + bonus },
        );
        if (tight.passed) {
          expect(loose.passed).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('survives 5000-level deep schema nesting without stack overflow across all walkers and catches shared-object MSB306 depth warnings', () => {
    let deep: Record<string, unknown> = { type: 'string', description: 'leaf' };
    for (let i = 0; i < 5000; i++) {
      deep = {
        type: 'object',
        additionalProperties: false,
        required: ['a'],
        properties: { a: deep },
      };
    }

    // 1. measureSchemaStats runs iteratively on heap without throwing RangeError
    const stats = measureSchemaStats(deep);
    expect(stats.maxDepth).toBeGreaterThan(5000);
    expect(stats.propertyCount).toBe(5000);

    // 2. canonicalJsonStringify & normalizeSchemaForOpenAiStrict throw clean bounded RangeError instead of V8 stack overflow
    expect(() => canonicalJsonStringify(deep)).toThrow(RangeError);
    expect(() => normalizeSchemaForOpenAiStrict(deep)).toThrow(RangeError);

    // 3. validateToolDialects, createBudgetLockfile, and checkSchemaBudget report MSB105 cleanly without throwing
    const deepTool = { name: 'deep_bomb', description: '5000 levels', inputSchema: deep };
    const issues = validateToolDialects(deepTool, ALL_DIALECTS);
    expect(issues.some((i) => i.ruleId === 'MSB105')).toBe(true);

    const lock = createBudgetLockfile([deepTool]);
    expect(lock.tools['deep_bomb']?.schemaHash).toBe('excessive-depth-error');

    const rep = checkSchemaBudget([deepTool]);
    expect(rep.passed).toBe(false);
    expect(rep.dialectIssues.some((i) => i.ruleId === 'MSB105')).toBe(true);

    // 4. Shared JS object visited at depth 2 and again at depth 7 must emit MSB306 & MSB401 at depth 7!
    const sharedLeaf: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['x'],
      properties: {
        x: {
          anyOf: [
            { type: 'string', description: 'str' },
            { type: 'null' },
          ],
          description: 'nullable str',
        },
      },
      description: 'shared leaf',
    };
    const dagSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['shallow', 'd2'],
      properties: {
        shallow: sharedLeaf,
        d2: {
          type: 'object',
          additionalProperties: false,
          required: ['d3'],
          description: 'd2',
          properties: {
            d3: {
              type: 'object',
              additionalProperties: false,
              required: ['d4'],
              description: 'd3',
              properties: {
                d4: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['d5'],
                  description: 'd4',
                  properties: {
                    d5: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['d6'],
                      description: 'd5',
                      properties: { d6: sharedLeaf },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const dagIssues = validateToolDialects({ name: 'dag_tool', description: 'dag', inputSchema: dagSchema }, ALL_DIALECTS);
    expect(dagIssues.some((i) => i.ruleId === 'MSB306' && i.schemaPath.includes('d6'))).toBe(true);
    expect(dagIssues.some((i) => i.ruleId === 'MSB401')).toBe(true);

    // 5. $defs with __proto__ in normalizeSchemaForOpenAiStrict ($ref root + normal root)
    const defsProto = JSON.parse(
      '{"type":"object","$defs":{"__proto__":{"type":"number","minimum":0}},"properties":{"x":{"$ref":"#/$defs/__proto__"}}}',
    ) as Record<string, unknown>;
    const normDefs = normalizeSchemaForOpenAiStrict(defsProto);
    expect(Object.hasOwn(normDefs['$defs'] as object, '__proto__')).toBe(true);

    const refRootWithDefs = JSON.parse(
      '{"$ref":"#/$defs/__proto__","$defs":{"__proto__":{"type":"string"}}}',
    ) as Record<string, unknown>;
    const normRefRoot = normalizeSchemaForOpenAiStrict(refRootWithDefs);
    expect(Object.hasOwn(normRefRoot['$defs'] as object, '__proto__')).toBe(true);
  });

  it('interoperates live with @modelcontextprotocol/sdk Server + StdioServerTransport and Streamable HTTP SSE/JSON endpoints', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'msb-mcp-sdk-'));
    try {
      // Verify programmatic @modelcontextprotocol/sdk Server handler contract
      const sdkServer = new Server({ name: 'demo-sdk-server', version: '1.0.0' }, { capabilities: { tools: {} } });
      sdkServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'sdk_tool',
            description: 'Live tool from official MCP SDK',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['q'],
              properties: { q: { type: 'string', description: 'Search query' } },
            },
          },
        ],
      }));
      expect(sdkServer).toBeDefined();

      // Spawn a real @modelcontextprotocol/sdk StdioServerTransport script via introspectStdioMcpTools (including 70KB stderr noise)
      const stdioSrvPath = join(tmp, 'sdk-stdio-server.mjs');
      writeFileSync(
        stdioSrvPath,
        `import { Server } from ${JSON.stringify(pathToFileURL(resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js')).href)};
import { StdioServerTransport } from ${JSON.stringify(pathToFileURL(resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')).href)};
import { ListToolsRequestSchema } from ${JSON.stringify(pathToFileURL(resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/types.js')).href)};

process.stderr.write('E'.repeat(70000) + '\\n');
process.stdout.write('non-json banner line\\n');
const srv = new Server({ name: 'sdk-stdio', version: '1.0.0' }, { capabilities: { tools: {} } });
srv.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: 'search_docs',
    description: 'Search documentation by keyword.',
    annotations: { readOnlyHint: true },
    _meta: { owner: 'docs-team' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: { query: { type: 'string', description: 'Keyword query' } }
    }
  }]
}));
await srv.connect(new StdioServerTransport());
`,
        'utf8',
      );

      const liveStdioTools = await introspectStdioMcpTools(`"${process.execPath}" "${stdioSrvPath}"`);
      expect(liveStdioTools).toHaveLength(1);
      expect(liveStdioTools[0]?.name).toBe('search_docs');
      expect(liveStdioTools[0]?._meta).toEqual({ owner: 'docs-team' });

      // Early child exit rejects immediately (< 400ms even with 5000ms timeout) instead of hanging!
      const t0 = Date.now();
      await expect(introspectStdioMcpTools(`"${process.execPath}" -e "process.exit(1)"`, 5000)).rejects.toThrow(
        /exited before tools\/list/,
      );
      expect(Date.now() - t0).toBeLessThan(1500);
      await expect(introspectStdioMcpTools('   ')).rejects.toThrow(/Empty --stdio/);
      await expect(introspectStdioMcpTools('"unterminated quote')).rejects.toThrow(/Unterminated/);

      // HTTP MCP introspection across SSE, JSON, session header forwarding, HTTP 500, and unmatched SSE stream
      let mode: 'sse-ok' | 'sse-no-match' | 'json-ok' | 'json-err' | 'init-500' | 'list-500' = 'sse-ok';
      let sawSessionHdr = '';
      const httpSrv = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string };

        if (body.method === 'initialize') {
          if (mode === 'init-500') {
            res.writeHead(500).end('boom');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-abc' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25' } }));
          return;
        }

        sawSessionHdr = String(req.headers['mcp-session-id'] ?? '');
        if (mode === 'list-500') {
          res.writeHead(503).end('unavailable');
          return;
        }
        if (mode === 'json-ok') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'http_json_tool',
                    description: 'HTTP JSON tool',
                    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (mode === 'json-err') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method disabled' } }));
          return;
        }
        if (mode === 'sse-no-match') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\n\ndata: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          'data: not-json\n\n' +
            'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\n\n' +
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'http_sse_tool',
                    description: 'HTTP SSE tool',
                    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
                  },
                ],
              },
            })}\n\n`,
        );
      });

      await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', () => r()));
      const port = (httpSrv.address() as AddressInfo).port;
      const endpoint = `http://127.0.0.1:${port}/mcp`;
      try {
        const sseTools = await introspectHttpMcpTools(endpoint);
        expect(sseTools[0]?.name).toBe('http_sse_tool');
        expect(sawSessionHdr).toBe('sid-abc');

        mode = 'json-ok';
        const jsonTools = await introspectHttpMcpTools(endpoint);
        expect(jsonTools[0]?.name).toBe('http_json_tool');

        mode = 'json-err';
        await expect(introspectHttpMcpTools(endpoint)).rejects.toThrow(/JSON-RPC error/);

        mode = 'sse-no-match';
        await expect(introspectHttpMcpTools(endpoint)).rejects.toThrow(/without a tools\/list/);

        mode = 'init-500';
        await expect(introspectHttpMcpTools(endpoint)).rejects.toThrow(/HTTP 500/);

        mode = 'list-500';
        await expect(introspectHttpMcpTools(endpoint)).rejects.toThrow(/HTTP 503/);
      } finally {
        await new Promise<void>((r) => httpSrv.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('covers tokenizer stats, Standard Schema v1 edge cases, budget violations MSB500-MSB506, SARIF/JUnit/Markdown escaping, and CLI exit codes 0/1/2', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'msb-cli-cov-'));
    try {
      // 1. Tokenizer & stats with patternProperties, dependentSchemas, if/then/else, contains, propertyNames
      expect(estimateTextTokens('')).toBe(0);
      expect(estimateTextTokens('   ')).toBe(0);
      expect(estimateJsonSchemaTokens(undefined)).toBe(0);
      expect(canonicalJsonStringify(Number.NaN)).toBe('null');

      const richStats = measureSchemaStats({
        type: 'object',
        properties: { a: { type: 'string' } },
        patternProperties: { '^x-': { type: 'object', properties: { nested: { type: 'number' } } } },
        dependentSchemas: { a: { type: 'object', properties: { dep: { type: 'boolean' } } } },
        if: { properties: { cond: { type: 'string' } } },
        then: { properties: { t: { type: 'string' } } },
        else: { properties: { e: { type: 'string' } } },
        contains: { type: 'string' },
        propertyNames: { type: 'string' },
      });
      expect(richStats.propertyCount).toBe(7);
      expect(richStats.maxDepth).toBeGreaterThanOrEqual(3);

      // 2. Standard Schema v1 & makeNullableSchema branches
      expect(isStandardSchemaV1(null)).toBe(false);
      expect(isStandardSchemaV1({ '~standard': { version: 2 } })).toBe(false);
      const v1Only = { '~standard': { version: 1 as const, vendor: 'valibot' } };
      expect(isStandardSchemaV1(v1Only)).toBe(true);
      expect(isStandardJsonSchema(v1Only)).toBe(false);
      expect(() => defineAuditedMcpTool({ name: 'bad', inputSchema: v1Only })).toThrow(/StandardJSONSchemaV1/);
      expect(() => defineAuditedMcpTool({ name: 'bad2', inputSchema: 'not-an-obj' as unknown as Record<string, unknown> })).toThrow(
        /Expected a JSON Schema/,
      );

      const noOutputStd = {
        '~standard': {
          version: 1 as const,
          vendor: 'arktype',
          jsonSchema: {
            input: () => ({ type: 'object', properties: {} }),
          },
        },
      };
      expect(() =>
        defineAuditedMcpTool({ name: 'no_out', inputSchema: noOutputStd, outputSchema: noOutputStd }),
      ).toThrow(/outputSchema/);

      const fullStd = {
        '~standard': {
          version: 1 as const,
          vendor: 'zod',
          jsonSchema: {
            input: () => ({
              type: 'object',
              required: [],
              $defs: { RefT: { type: 'string' } },
              properties: {
                byRef: { $ref: '#/$defs/RefT' },
                byConst: { const: 'fixed' },
                byNullConst: { const: null },
                byEnum: { enum: ['a', 'b'] },
                byNullType: { type: 'null' },
                byArrType: { type: ['string', 'number'] },
                byAnyOf: { anyOf: [{ type: 'string' }, { type: 'number' }] },
                byUntyped: { description: 'untyped' },
              },
            }),
            output: () => ({ type: 'object', properties: { ok: { type: 'boolean' } } }),
          },
        },
      };
      const defined = defineAuditedMcpTool({
        name: 'full_std',
        description: 'Full standard tool',
        inputSchema: fullStd,
        outputSchema: fullStd,
        strictOpenAi: true,
      });
      expect(defined.outputSchema).toBeDefined();
      expect(() =>
        normalizeSchemaForOpenAiStrict({ type: 'object', additionalProperties: true, properties: {} }),
      ).toThrow(/additionalProperties/);

      // 3. Payload extraction, lockfile diffing (added/removed/modified/unchanged, zero-token baseline), MSB500-506, outputSchema MSB009, Markdown XSS escaping, SARIF version 0.1.3
      expect(() => extractToolsFromPayload('invalid')).toThrow(/Expected an MCP tools/);
      expect(() => extractToolsFromPayload([{ description: 'no-name' }])).toThrow(/missing string "name"/);
      expect(extractToolsFromPayload({ result: { tools: [{ name: 'p_tool', parameters: { type: 'object', properties: {} } }] } })[0]?.name).toBe('p_tool');

      expect(() => validateBudgetLockfile(null)).toThrow(/Invalid \.mcp-budget\.json/);
      expect(() =>
        validateBudgetLockfile({ version: 1, totalTokens: 10, toolCount: 1, tools: { bad: { totalTokens: 'x' } } }),
      ).toThrow(/entry for tool "bad"/);

      const baseLock = createBudgetLockfile([
        { name: 'keep_same', description: 'same', inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
        { name: 'will_grow', description: 'short', inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
        { name: 'will_remove', description: 'gone', inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
      ]);
      const headTools = [
        { name: 'keep_same', description: 'same', inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
        {
          name: 'will_grow',
          description: 'much longer description adding substantial prompt context tokens to trigger growth gates',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['a'],
            properties: {
              a: {
                type: 'object',
                additionalProperties: false,
                required: ['b'],
                description: 'a',
                properties: { b: { type: 'string', description: 'b' } },
              },
            },
          },
        },
        {
          name: 'added|tool`<img src=x>',
          description: 'added',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          outputSchema: 'invalid-output-schema' as unknown as Record<string, unknown>,
        },
        {
          name: 'added|tool`<img src=x>',
          description: 'duplicate name trigger MSB500',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        },
      ];

      const fullAudit = checkSchemaBudget(
        headTools,
        {
          maxToolCount: 2,
          maxTotalTokens: 20,
          maxToolTokens: 15,
          maxSchemaDepth: 1,
          maxGrowthTokens: 1,
          maxGrowthPercent: 0.5,
        },
        baseLock,
      );
      expect(fullAudit.passed).toBe(false);
      for (const code of ['MSB500', 'MSB501', 'MSB502', 'MSB503', 'MSB504', 'MSB505', 'MSB506']) {
        expect(fullAudit.budgetViolations.some((v) => v.ruleId === code)).toBe(true);
      }
      expect(fullAudit.dialectIssues.some((d) => d.ruleId === 'MSB009')).toBe(true);
      expect(fullAudit.diff?.entries.map((e) => e.status)).toEqual(
        expect.arrayContaining(['added', 'removed', 'modified', 'unchanged']),
      );

      // Zero-baseline diff
      const emptyLock = createBudgetLockfile([]);
      expect(diffBudgetLockfile(emptyLock, baseLock).deltaPercent).toBeNull();

      const md = formatMarkdownPrReport(fullAudit);
      expect(md).not.toContain('<img src=x>');
      expect(md).toContain('&lt;img src=x&gt;');

      const sarif = budgetReportToSarif(fullAudit, 'tools.json');
      expect(sarif.runs[0]?.tool.driver.version).toBe(MCP_SCHEMA_BUDGET_VERSION);
      expect(validateSarifLog(sarif).valid).toBe(true);
      expect(budgetReportToJUnit(fullAudit, 'tools.json').failures).toBeGreaterThan(0);

      // 4. CLI comprehensive coverage: help, version, snapshot (--json & text), check (all flags & formats), GITHUB_STEP_SUMMARY, and exit code 2 vs 1 vs 0
      expect((await captureCli([])).code).toBe(0);
      expect((await captureCli(['--help'])).stdout).toContain('Usage:');
      expect((await captureCli(['--version'])).stdout.trim()).toBe(MCP_SCHEMA_BUDGET_VERSION);

      const toolsFile = join(tmp, 'tools.json');
      const lockFile = join(tmp, '.mcp-budget.json');
      const sarifOut = join(tmp, 'out.sarif');
      const summaryFile = join(tmp, 'step-summary.md');
      writeFileSync(
        toolsFile,
        JSON.stringify({
          tools: [
            {
              name: 'clean_tool',
              description: 'Clean tool description',
              inputSchema: {
                type: 'object',
                additionalProperties: false,
                required: ['id'],
                properties: { id: { type: 'string', description: 'Identifier' } },
              },
            },
          ],
        }),
        'utf8',
      );

      const snapJson = await captureCli(['snapshot', toolsFile, `-o=${lockFile}`, '--json']);
      expect(snapJson.code).toBe(0);
      expect(JSON.parse(snapJson.stdout).toolCount).toBe(1);

      const prevSummary = process.env['GITHUB_STEP_SUMMARY'];
      process.env['GITHUB_STEP_SUMMARY'] = summaryFile;
      try {
        const chkPass = await captureCli([
          'check',
          toolsFile,
          `--baseline=${lockFile}`,
          '--max-total=500',
          '--max-tool=500',
          '--max-count=5',
          '--max-depth=5',
          '--max-growth-tokens=50',
          '--max-growth-pct=10',
          '--dialects=mcp-2026-core,openai-strict',
          '--format=sarif',
          '-o',
          sarifOut,
          '--json',
        ]);
        expect(chkPass.code).toBe(0);
        expect(JSON.parse(chkPass.stdout).passed).toBe(true);
        expect(readFileSync(summaryFile, 'utf8')).toContain('MCP Schema & Token Budget Report');

        expect((await captureCli(['check', toolsFile, '--format', 'junit'])).stdout).toContain('<testsuites');
        expect((await captureCli(['check', toolsFile, '--format', 'markdown'])).stdout).toContain('PASSED');

        // Violation -> exit code 1
        const chkFail = await captureCli(['check', toolsFile, '--max-total', '1', '--json']);
        expect(chkFail.code).toBe(1);
        expect(JSON.parse(chkFail.stdout).passed).toBe(false);
      } finally {
        if (prevSummary !== undefined) process.env['GITHUB_STEP_SUMMARY'] = prevSummary;
        else delete process.env['GITHUB_STEP_SUMMARY'];
      }

      // Usage / IO / parse errors -> exit code 2 (and structured JSON on stdout when --json / --format json!)
      expect((await captureCli(['unknown-cmd'])).code).toBe(2);
      const errJson = await captureCli(['check', join(tmp, 'missing.json'), '--format', 'json']);
      expect(errJson.code).toBe(2);
      expect(JSON.parse(errJson.stdout).passed).toBe(false);

      expect((await captureCli(['check'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, 'extra.json'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--url', 'http://127.0.0.1:1'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--unknown-flag'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--max-total'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--max-total', '-5'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--max-growth-pct', 'abc'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--dialects', ','])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--dialects', 'bogus-dialect'])).code).toBe(2);
      expect((await captureCli(['check', toolsFile, '--format', 'xml'])).code).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
