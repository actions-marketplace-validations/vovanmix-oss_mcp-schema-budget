# Architecture — `mcp-schema-budget`

## Design Invariants

1. **Multi-Dialect Compatibility Compiler (`src/dialects.ts`):**
   Simultaneously checks MCP `tools/list` definitions against `mcp-2026-core`, `anthropic-claude`, `openai-strict`, and `google-gemini` tool-schema grammars, including graph cycle detection on local `#/$defs/...` JSON Pointers.
2. **Deterministic Subword Token Estimator (`src/tokenizer.ts`):**
   Splits camelCase/snake_case identifiers, JSON structural tokens, and multi-byte UTF-8 runs deterministically without multi-megabyte BPE tables or network calls, ensuring zero-flake lockfile diffs across OSes and Node versions.
3. **Lockfile Regression Gate (`src/budget.ts`):**
   `.mcp-budget.json` tracks per-tool token breakdowns and 64-bit FNV-1a schema hashes (`ci-report-kit`), emitting Markdown PR diff tables, OASIS SARIF 2.1.0, and JUnit XML.
