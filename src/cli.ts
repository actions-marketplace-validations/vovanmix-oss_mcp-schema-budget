#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { serializeJUnit } from 'ci-report-kit';
import {
  budgetReportToJUnit,
  budgetReportToSarif,
  checkSchemaBudget,
  createBudgetLockfile,
  extractToolsFromPayload,
  formatMarkdownPrReport,
} from './budget.js';
import type { BudgetLockfile, BudgetPolicy, ClientDialect } from './types.js';

const HELP = `mcp-schema-budget — Deterministic MCP tool-schema compatibility & token-budget CI gate

Usage:
  mcp-schema-budget check <tools.json> [--baseline <.mcp-budget.json>] [--max-total <tokens>] [--max-tool <tokens>] [--max-growth-pct <pct>] [--dialects mcp-2026-core,anthropic-claude,openai-strict,google-gemini] [--format markdown|json|sarif|junit] [-o <out>]
  mcp-schema-budget snapshot <tools.json> [-o .mcp-budget.json]
`;

export async function runCli(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }

  const cmd = argv[0];
  const args = argv.slice(1);
  const target = args.find((a) => !a.startsWith('-'));

  try {
    if (!target) throw new Error(`${cmd} requires a <tools.json> file path`);
    const raw = await readFile(target, 'utf8');
    const tools = extractToolsFromPayload(JSON.parse(raw));

    const getFlag = (name: string): string | undefined => {
      const idx = args.indexOf(name);
      return idx !== -1 ? args[idx + 1] : undefined;
    };

    const outPath = getFlag('-o') ?? getFlag('--output');

    if (cmd === 'snapshot') {
      const lock = createBudgetLockfile(tools);
      const serialized = JSON.stringify(lock, null, 2) + '\n';
      const dest = outPath ?? '.mcp-budget.json';
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, serialized, 'utf8');
      process.stdout.write(`Wrote MCP budget lockfile (${lock.toolCount} tools, ${lock.totalTokens} tokens) -> ${dest}\n`);
      return 0;
    }

    if (cmd === 'check') {
      const policy: BudgetPolicy = {};
      const maxTotal = getFlag('--max-total');
      if (maxTotal) policy.maxTotalTokens = Number.parseInt(maxTotal, 10);
      const maxTool = getFlag('--max-tool');
      if (maxTool) policy.maxToolTokens = Number.parseInt(maxTool, 10);
      const maxGrowthPct = getFlag('--max-growth-pct');
      if (maxGrowthPct) policy.maxGrowthPercent = Number.parseFloat(maxGrowthPct);
      const dialectsRaw = getFlag('--dialects');
      if (dialectsRaw) {
        policy.targetDialects = dialectsRaw.split(',').map((s) => s.trim() as ClientDialect);
      }

      let baseline: BudgetLockfile | undefined;
      const baselinePath = getFlag('--baseline');
      if (baselinePath) {
        baseline = JSON.parse(await readFile(baselinePath, 'utf8')) as BudgetLockfile;
      }

      const report = checkSchemaBudget(tools, policy, baseline);
      const format = getFlag('--format') ?? 'markdown';
      let rendered: string;
      if (format === 'json') {
        rendered = JSON.stringify(report, null, 2) + '\n';
      } else if (format === 'sarif') {
        rendered = JSON.stringify(budgetReportToSarif(report, target), null, 2) + '\n';
      } else if (format === 'junit') {
        rendered = serializeJUnit(budgetReportToJUnit(report, target));
      } else {
        rendered = formatMarkdownPrReport(report);
      }

      if (outPath) {
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, rendered, 'utf8');
      } else {
        process.stdout.write(rendered);
      }
      return report.passed ? 0 : 1;
    }

    throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`mcp-schema-budget error: ${msg}\n`);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
