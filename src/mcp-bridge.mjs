import readline from 'node:readline';
import { UltrathinkClient } from './client.mjs';

const MAX_CONCURRENCY = 8;
const MAX_QUEUE_DEPTH = 128;
const MAX_LINE_BYTES = 1024 * 1024;

/**
 * Zero-dependency Stdio <-> Streamable-HTTP MCP Bridge.
 * Connects Claude Desktop, Cursor, Windsurf, Cline, Zed directly to
 * https://api.eurocompliancestudio.com/mcp (all 41 tools).
 */
export function startMcpStdioBridge(options = {}) {
  const opts = options ?? {};
  const client = opts.client || new UltrathinkClient(opts);
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const errOut = opts.stderr || process.stderr;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const queue = [];
  const inFlight = new Set();
  let inputEnded = false;
  let resolveDrained;
  const drained = new Promise((resolve) => { resolveDrained = resolve; });

  function maybeFinish() {
    if (inputEnded && queue.length === 0 && inFlight.size === 0) {
      resolveDrained();
    }
  }

  async function handleLine(line) {
    if (line.length > MAX_LINE_BYTES || Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      output.write(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: frame exceeds 1 MiB limit' },
      }) + '\n');
      return;
    }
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

    if (!msg || typeof msg !== 'object' || Array.isArray(msg) ||
        msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
      output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }) + '\n');
      return;
    }

    // JSON-RPC notifications (no id) require no response.
    // Request IDs must be a string or safe integer (reject null, floats, objects, arrays, booleans).
    const isNotification = !Object.hasOwn(msg, 'id') || msg.id === undefined;
    if (!isNotification) {
      const validId = typeof msg.id === 'string' || Number.isSafeInteger(msg.id);
      if (!validId) {
        output.write(JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: id must be a string or safe integer' },
        }) + '\n');
        return;
      }
    }

    if (isNotification && (msg.method.startsWith('notifications/') || msg.method === 'initialized')) {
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

  function pump() {
    while (inFlight.size < MAX_CONCURRENCY && queue.length > 0) {
      const line = queue.shift();
      let task;
      task = handleLine(line)
        .catch((err) => {
          errOut.write(`[ultrathink-decision-desk] bridge error: ${err?.message || String(err)}\n`);
        })
        .finally(() => {
          inFlight.delete(task);
          if (inFlight.size + queue.length < MAX_CONCURRENCY && !inputEnded) {
            rl.resume();
          }
          pump();
          maybeFinish();
        });
      inFlight.add(task);
    }
    if (inFlight.size + queue.length >= MAX_CONCURRENCY && !inputEnded) {
      rl.pause();
    }
    maybeFinish();
  }

  rl.on('line', (line) => {
    if (queue.length >= MAX_QUEUE_DEPTH) {
      const trimmed = line.trim();
      if (!trimmed) return;
      let reqId = null;
      if (line.length <= MAX_LINE_BYTES) {
        try {
          const msg = JSON.parse(trimmed);
          if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
            if (typeof msg.method === 'string' && !('id' in msg)) return; // JSON-RPC 2.0 notification: MUST NOT reply
            if (typeof msg.id === 'string' || Number.isSafeInteger(msg.id)) reqId = msg.id;
          }
        } catch { /* fall through with id: null */ }
      }
      output.write(JSON.stringify({
        jsonrpc: '2.0',
        id: reqId,
        error: { code: -32000, message: 'Bridge overloaded: pending request queue cap exceeded' },
      }) + '\n');
      return;
    }
    queue.push(line);
    pump();
  });

  rl.on('close', () => {
    inputEnded = true;
    pump();
    maybeFinish();
  });

  Object.defineProperty(rl, 'drained', { value: drained, enumerable: false });
  return rl;
}
