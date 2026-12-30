#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serializeJUnit } from 'ci-report-kit';
import {
  budgetReportToJUnit,
  budgetReportToSarif,
  checkSchemaBudget,
  createBudgetLockfile,
  extractToolsFromPayload,
  formatMarkdownPrReport,
} from './budget.js';
import { ALL_DIALECTS } from './dialects.js';
import type { BudgetLockfile, BudgetPolicy, ClientDialect } from './types.js';

const HELP = `mcp-schema-budget — Deterministic MCP tool-schema compatibility & token-budget CI gate

Usage:
  mcp-schema-budget check <tools.json> [--baseline <.mcp-budget.json>] [--max-total <tokens>] [--max-tool <tokens>] [--max-count <tools>] [--max-depth <depth>] [--max-growth-tokens <tokens>] [--max-growth-pct <pct>] [--dialects mcp-2026-core,anthropic-claude,openai-strict,google-gemini] [--format markdown|json|sarif|junit] [-o <out>]
  mcp-schema-budget snapshot <tools.json> [-o .mcp-budget.json]
`;

const VALUE_FLAGS = new Set([
  '-o',
  '--output',
  '--baseline',
  '--max-total',
  '--max-tool',
  '--max-count',
  '--max-depth',
  '--max-growth-tokens',
  '--max-growth-pct',
  '--dialects',
  '--format',
]);

const VALID_FORMATS = new Set(['markdown', 'json', 'sarif', 'junit']);
const VALID_DIALECTS = new Set<string>(ALL_DIALECTS);

function parseNonNegativeInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid ${flagName} "${raw}"; expected a non-negative integer`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid ${flagName} "${raw}"; expected a safe non-negative integer`);
  }
  return n;
}

function parseNonNegativeFloat(raw: string, flagName: string): number {
  const n = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${flagName} "${raw}"; expected a non-negative number`);
  }
  return n;
}

export async function runCli(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }

  const cmd = argv[0];
  const args = argv.slice(1);
  const positional = args.filter((a, idx) => {
    if (a.startsWith('-')) return false;
    const prev = idx > 0 ? args[idx - 1]! : '';
    return !VALUE_FLAGS.has(prev);
  });
  const target = positional[0];

  try {
    if (cmd !== 'check' && cmd !== 'snapshot') {
      throw new Error(`Unknown command "${String(cmd)}". Run with --help for usage.`);
    }
    if (!target) throw new Error(`${cmd} requires a <tools.json> file path`);

    const getFlag = (name: string): string | undefined => {
      const idx = args.indexOf(name);
      if (idx === -1) return undefined;
      const val = args[idx + 1];
      if (val === undefined || val.startsWith('-')) {
        throw new Error(`Flag ${name} requires a value`);
      }
      return val;
    };

    const raw = await readFile(target, 'utf8');
    const tools = extractToolsFromPayload(JSON.parse(raw));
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

    const policy: BudgetPolicy = {};
    const maxTotal = getFlag('--max-total');
    if (maxTotal !== undefined) policy.maxTotalTokens = parseNonNegativeInt(maxTotal, '--max-total');
    const maxTool = getFlag('--max-tool');
    if (maxTool !== undefined) policy.maxToolTokens = parseNonNegativeInt(maxTool, '--max-tool');
    const maxCount = getFlag('--max-count');
    if (maxCount !== undefined) policy.maxToolCount = parseNonNegativeInt(maxCount, '--max-count');
    const maxDepth = getFlag('--max-depth');
    if (maxDepth !== undefined) policy.maxSchemaDepth = parseNonNegativeInt(maxDepth, '--max-depth');
    const maxGrowthTokens = getFlag('--max-growth-tokens');
    if (maxGrowthTokens !== undefined) {
      policy.maxGrowthTokens = parseNonNegativeInt(maxGrowthTokens, '--max-growth-tokens');
    }
    const maxGrowthPct = getFlag('--max-growth-pct');
    if (maxGrowthPct !== undefined) policy.maxGrowthPercent = parseNonNegativeFloat(maxGrowthPct, '--max-growth-pct');

    const dialectsRaw = getFlag('--dialects');
    if (dialectsRaw !== undefined) {
      const parsedDialects = dialectsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsedDialects.length === 0) {
        throw new Error('--dialects requires at least one dialect name');
      }
      for (const d of parsedDialects) {
        if (!VALID_DIALECTS.has(d)) {
          throw new Error(`Unknown dialect "${d}"; expected one of: ${ALL_DIALECTS.join(', ')}`);
        }
      }
      policy.targetDialects = parsedDialects as ClientDialect[];
    }

    const format = getFlag('--format') ?? 'markdown';
    if (!VALID_FORMATS.has(format)) {
      throw new Error(`Invalid --format "${format}"; expected markdown, json, sarif, or junit`);
    }

    let baseline: BudgetLockfile | undefined;
    const baselinePath = getFlag('--baseline');
    if (baselinePath) {
      baseline = JSON.parse(await readFile(baselinePath, 'utf8')) as BudgetLockfile;
    }

    const report = checkSchemaBudget(tools, policy, baseline);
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`mcp-schema-budget error: ${msg}\n`);
    return 1;
  }
}

function isDirectCliExecution(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(resolve(argv1));
  } catch {
    return metaUrl === pathToFileURL(resolve(argv1)).href;
  }
}

if (isDirectCliExecution(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
