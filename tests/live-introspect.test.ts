import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

describe('zero-config live --stdio MCP introspection & GitHub Step Summary', () => {
  it('spawns a live stdio MCP server, introspects tools/list, and writes GITHUB_STEP_SUMMARY', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'msb-stdio-'));
    const serverScript = join(tmp, 'mock-mcp.mjs');
    const summaryFile = join(tmp, 'summary.md');
    writeFileSync(
      serverScript,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim().startsWith('{')) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'get_quote', description: 'Fetch stock quote', inputSchema: { type: 'object', properties: { ticker: { type: 'string', description: 'Ticker symbol' } }, required: ['ticker'], additionalProperties: false } }] } }) + '\\n');
  }
});`,
      'utf8',
    );
    try {
      process.env['GITHUB_STEP_SUMMARY'] = summaryFile;
      const code = await runCli(['check', '--stdio', `${process.execPath} ${serverScript}`, '--max-total', '500']);
      expect(code).toBe(0);
      const md = readFileSync(summaryFile, 'utf8');
      expect(md).toContain('<!-- vovanmix-oss:mcp-schema-budget -->');
      expect(md).toContain('get_quote');
    } finally {
      delete process.env['GITHUB_STEP_SUMMARY'];
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
