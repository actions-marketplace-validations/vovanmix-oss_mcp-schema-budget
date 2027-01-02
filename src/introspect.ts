import { spawn } from 'node:child_process';
import { extractToolsFromPayload, MCP_SCHEMA_BUDGET_VERSION } from './budget.js';
import type { McpToolDefinition } from './types.js';

function splitCommand(cmdLine: string): string[] {
  const args: string[] = [];
  let cur = '';
  let inTok = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i]!;
    if (quote) {
      inTok = true;
      if (ch === '\\' && quote === '"' && i + 1 < cmdLine.length) cur += cmdLine[++i]!;
      else if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inTok = true;
    } else if (/\s/.test(ch)) {
      if (inTok) {
        args.push(cur);
        cur = '';
        inTok = false;
      }
    } else {
      cur += ch;
      inTok = true;
    }
  }
  if (quote) {
    throw new Error(`Unterminated ${quote} quote in --stdio command`);
  }
  if (inTok) args.push(cur);
  return args;
}

export async function introspectStdioMcpTools(commandLine: string, timeoutMs = 15_000): Promise<McpToolDefinition[]> {
  const parts = splitCommand(commandLine);
  if (parts.length === 0) throw new Error('Empty --stdio command');
  const [cmd, ...args] = parts;

  return await new Promise<McpToolDefinition[]>((resolve, reject) => {
    const child = spawn(cmd!, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let settled = false;
    child.stderr.resume();
    child.stdin.on('error', () => {});

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill('SIGTERM');
        } catch {}
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for MCP tools/list from stdio command`));
      }
    }, timeoutMs);

    const finish = (err?: Error, tools?: McpToolDefinition[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {}
      if (err) reject(err);
      else resolve(tools ?? []);
    };

    child.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    child.once('close', (code, signal) => {
      finish(new Error(`MCP stdio process exited before tools/list (code=${String(code)}, signal=${String(signal)})`));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg['id'] === 1) {
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n' +
                JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
            );
          } else if (msg['id'] === 2) {
            if (msg['error']) {
              finish(new Error(`MCP stdio tools/list returned JSON-RPC error: ${JSON.stringify(msg['error'])}`));
              return;
            }
            try {
              finish(undefined, extractToolsFromPayload(msg));
            } catch (extractErr) {
              finish(extractErr instanceof Error ? extractErr : new Error(String(extractErr)));
            }
            return;
          }
        } catch {
          // ignore non-JSON stdout lines
        }
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'mcp-schema-budget', version: MCP_SCHEMA_BUDGET_VERSION },
        },
      }) + '\n',
    );
  });
}

export async function introspectHttpMcpTools(url: string, timeoutMs = 15_000): Promise<McpToolDefinition[]> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const initRes = await fetch(url, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'mcp-schema-budget', version: MCP_SCHEMA_BUDGET_VERSION },
      },
    }),
  });
  if (!initRes.ok) {
    throw new Error(`MCP HTTP initialize failed with HTTP ${initRes.status}`);
  }
  const sessionId = initRes.headers.get('mcp-session-id');
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  await initRes.text();

  const listRes = await fetch(url, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  if (!listRes.ok) {
    throw new Error(`MCP HTTP tools/list failed with HTTP ${listRes.status}`);
  }
  const raw = await listRes.text();
  const contentType = (listRes.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter((d) => d.length > 0 && d !== '[DONE]');
    for (const d of dataLines) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(d) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed['id'] === 2 && parsed['error']) {
        throw new Error(`MCP HTTP tools/list returned JSON-RPC error: ${JSON.stringify(parsed['error'])}`);
      }
      if (parsed['id'] === 2 || parsed['result']) {
        return extractToolsFromPayload(parsed);
      }
    }
    throw new Error('MCP HTTP SSE stream ended without a tools/list JSON-RPC response');
  }

  const parsedJson = JSON.parse(raw) as Record<string, unknown>;
  if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson) && parsedJson['error']) {
    throw new Error(`MCP HTTP tools/list returned JSON-RPC error: ${JSON.stringify(parsedJson['error'])}`);
  }
  return extractToolsFromPayload(parsedJson);
}
