# mcp-schema-budget

Deterministic **Model Context Protocol (MCP) tool-schema cross-client compatibility validator**, **`@standard-schema/spec` v1 adapter**, and **context-token budget CI gate** with zero LLM calls.

Prevents two common MCP production regressions on every pull request:
1. **Silent Client Schema Rejections:** Audits `tools/list` JSON Schemas simultaneously against `mcp-2026-core`, `anthropic-claude`, `openai-strict`, and `google-gemini` function-compiler constraints (catching cyclic `$ref`, unresolved pointers, root `oneOf`/`anyOf`, missing `items` on arrays, Gemini-incompatible `patternProperties`, and OpenAI strict-mode `additionalProperties: false` / `required` invariants).
2. **Context-Window Token Bloat:** Measures deterministic subword-heuristic prompt token footprints per tool and across the entire MCP server against a committed `.mcp-budget.json` lockfile, failing PRs that exceed `maxTotalTokens`, `maxToolTokens`, or `maxGrowthPercent`.

## Installation

```bash
npm install -D mcp-schema-budget
```

## Programmatic Usage

```ts
import {
  checkSchemaBudget,
  createBudgetLockfile,
  defineAuditedMcpTool,
  formatMarkdownPrReport,
} from 'mcp-schema-budget';

const tools = [
  defineAuditedMcpTool({
    name: 'query_metrics',
    description: 'Fetch time-series service metrics by window.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['service', 'windowMinutes'],
      properties: {
        service: { type: 'string', description: 'Canonical service slug' },
        windowMinutes: { type: 'number', description: 'Lookback window in minutes' },
      },
    },
  }),
];

const report = checkSchemaBudget(tools, {
  maxTotalTokens: 2500,
  maxToolTokens: 400,
  maxGrowthPercent: 15,
});

console.log(formatMarkdownPrReport(report));
```

## CLI & GitHub Action

```bash
# Snapshot baseline token lockfile
npx mcp-schema-budget snapshot tools-list.json -o .mcp-budget.json

# Run CI regression & cross-client dialect check
npx mcp-schema-budget check tools-list.json \
  --baseline .mcp-budget.json \
  --max-total 4000 \
  --max-growth-pct 10 \
  --format markdown
```

```yaml
- uses: vovanmix-oss/mcp-schema-budget@v1
  with:
    tools-file: artifacts/tools-list.json
    baseline: .mcp-budget.json
    max-total: '4000'
    max-growth-pct: '10'
```

## Real-World 24-Tool MCP Server Benchmark (`npm run verify:real`)

Audit a 24-tool GitHub-style MCP server simultaneously against `mcp-2026-core`, `anthropic-claude`, `openai-strict`, and `google-gemini` function compilers plus `.mcp-budget.json` lockfile gating in one command:

```bash
npm run build && npm run verify:real
```

## Ecosystem (`vovanmix-oss`)

- [`ci-report-kit`](https://github.com/vovanmix-oss/ci-report-kit) — Zero-dep OASIS SARIF 2.1.0 & JUnit XML engine
- [`har-kit`](https://github.com/vovanmix-oss/har-kit) — Zero-dep HAR 1.2 validator & deterministic secret/OPSEC redactor
- [`mcp-schema-budget`](https://github.com/vovanmix-oss/mcp-schema-budget) — Cross-client MCP tool-schema validator & token-budget CI gate
- [`agent-config-guard`](https://github.com/vovanmix-oss/agent-config-guard) — Static security & OPSEC scanner for `.claude/`, `.codex/`, `.cursor/`, `AGENTS.md`, and `.mcp.json`
- [`vitest-mcp-conformance`](https://github.com/vovanmix-oss/vitest-mcp-conformance) — Dual-revision (`2025-11-25` & `2026-07-28`) MCP protocol conformance runner

## License

MIT
