import readline from 'node:readline';
import { UltrathinkClient } from './client.mjs';

/**
 * Zero-dependency Stdio <-> Streamable-HTTP MCP Bridge.
 * Connects Claude Desktop, Cursor, Windsurf, Cline, Zed directly to
 * https://api.eurocompliancestudio.com/mcp (all 41 tools).
 */
export function startMcpStdioBridge(options = {}) {
  const client = options.client || new UltrathinkClient(options);
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const errOut = options.stderr || process.stderr;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  async function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      const errResp = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON on stdin' },
      };
      output.write(`${JSON.stringify(errResp)}\n`);
      return;
    }

    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }) + '\n');
      return;
    }
    // JSON-RPC notifications (no id) require no response
    const isNotification = msg.id === undefined;
    if (isNotification && (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled')) {
      return;
    }

    if (msg.method === 'ping' && !isNotification) {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
      return;
    }

    try {
      const resp = await client.mcpRequest(msg);
      if (!isNotification && resp) {
        output.write(`${JSON.stringify(resp)}\n`);
      }
    } catch (err) {
      errOut.write(`[ultrathink-decision-desk] upstream error: ${err?.message || String(err)}\n`);
      if (!isNotification) {
        output.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: `Upstream MCP gateway error: ${err?.message || String(err)}` },
          })}\n`,
        );
      }
    }
  }

  rl.on('line', (line) => {
    handleLine(line).catch((err) => {
      errOut.write(`[ultrathink-decision-desk] bridge error: ${err?.message || String(err)}\n`);
    });
  });

  return rl;
}
