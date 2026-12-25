import { EventEmitter } from 'node:events';
import { UltrathinkClient } from './client.mjs';

const MAX_CONCURRENCY = 8;
const MAX_QUEUE_DEPTH = 128;
const MAX_PENDING_WRITES = 256;
const MAX_LINE_BYTES = 1024 * 1024;
const OVERSIZED_FRAME_ERROR = {
  jsonrpc: '2.0',
  id: null,
  error: { code: -32600, message: 'Invalid Request: frame exceeds 1 MiB limit' },
};

function exceedsMaxLineBytes(line) {
  return line.length > MAX_LINE_BYTES || Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES;
}

function detach(emitter, event, listener) {
  if (!emitter) return;
  if (typeof emitter.off === 'function') emitter.off(event, listener);
  else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, listener);
}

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

  const bridge = new EventEmitter();
  const queue = [];
  const inFlight = new Set();
  const pendingWrites = [];
  let lineChunks = [];
  let lineBytes = 0;
  let droppingOversized = false;
  let inputEnded = false;
  let closed = false;
  let userPaused = false;
  let inputPaused = false;
  let outputBackpressured = false;
  let outputClosed = false;
  let pendingOverflowLogged = false;
  let drainListenerAttached = false;
  let resolveDrained;
  const drained = new Promise((resolve) => { resolveDrained = resolve; });

  function maybeFinish() {
    if ((inputEnded || outputClosed) && queue.length === 0 && inFlight.size === 0 && !outputBackpressured && pendingWrites.length === 0) {
      resolveDrained();
    }
  }

  function updateInputFlow() {
    if (closed || inputEnded || outputClosed) return;
    const shouldPause = userPaused || outputBackpressured || (inFlight.size + queue.length >= MAX_CONCURRENCY);
    if (shouldPause && !inputPaused) {
      inputPaused = true;
      input.pause?.();
    } else if (!shouldPause && inputPaused) {
      inputPaused = false;
      input.resume?.();
    }
  }

  function detachDrainListeners() {
    if (!drainListenerAttached) return;
    drainListenerAttached = false;
    detach(output, 'drain', onOutputDrain);
    detach(output, 'close', onOutputCloseOrError);
    detach(output, 'error', onOutputCloseOrError);
  }

  function onOutputCloseOrError() {
    detachDrainListeners();
    outputClosed = true;
    outputBackpressured = false;
    queue.length = 0;
    while (pendingWrites.length > 0) {
      const item = pendingWrites.shift();
      item.resolve?.();
    }
    inputEnded = true;
    lineChunks = [];
    lineBytes = 0;
    droppingOversized = false;
    input.pause?.();
    emitCloseOnce();
    maybeFinish();
  }

  function attachDrainListeners() {
    if (drainListenerAttached || outputClosed || typeof output.once !== 'function') return;
    drainListenerAttached = true;
    output.once('drain', onOutputDrain);
    output.once('close', onOutputCloseOrError);
    output.once('error', onOutputCloseOrError);
  }

  function safeWrite(data) {
    if (outputClosed) return null;
    try {
      return output.write(data);
    } catch {
      onOutputCloseOrError();
      return null;
    }
  }

  function onOutputDrain() {
    detachDrainListeners();
    if (outputClosed) return;
    outputBackpressured = false;
    while (pendingWrites.length > 0 && !outputClosed) {
      const item = pendingWrites.shift();
      if (item.data !== null) {
        const ok = safeWrite(item.data);
        if (outputClosed) {
          item.resolve?.();
          return;
        }
        if (ok === false && typeof output.once === 'function') {
          outputBackpressured = true;
          attachDrainListeners();
          pendingWrites.unshift({ data: null, resolve: item.resolve });
          break;
        }
      }
      item.resolve?.();
    }
    if (pendingWrites.length < MAX_PENDING_WRITES) pendingOverflowLogged = false;
    updateInputFlow();
    maybeFinish();
  }

  function writeFrame(payload) {
    if (outputClosed) return null;
    const data = `${JSON.stringify(payload)}\n`;
    if (outputBackpressured) {
      if (pendingWrites.length >= MAX_PENDING_WRITES) {
        if (!pendingOverflowLogged) {
          pendingOverflowLogged = true;
          try {
            errOut.write('[ultrathink-decision-desk] output backpressure cap reached; dropping frames until drain\n');
          } catch { /* ignore stderr failure */ }
        }
        return null;
      }
      return new Promise((resolve) => {
        pendingWrites.push({ data, resolve });
      });
    }
    const ok = safeWrite(data);
    if (outputClosed) return null;
    if (ok === false && typeof output.once === 'function') {
      outputBackpressured = true;
      updateInputFlow();
      attachDrainListeners();
      return new Promise((resolve) => {
        pendingWrites.push({ data: null, resolve });
      });
    }
    return null;
  }

  async function handleLine(line) {
    if (exceedsMaxLineBytes(line)) {
      const wait = writeFrame(OVERSIZED_FRAME_ERROR);
      if (wait) await wait;
      return;
    }
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      const wait = writeFrame({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON on stdin' },
      });
      if (wait) await wait;
      return;
    }

    if (!msg || typeof msg !== 'object' || Array.isArray(msg) ||
        msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
      const wait = writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      if (wait) await wait;
      return;
    }

    // JSON-RPC notifications (no id) require no response.
    // Request IDs must be a string or safe integer (reject null, floats, objects, arrays, booleans).
    const isNotification = !Object.hasOwn(msg, 'id') || msg.id === undefined;
    if (!isNotification) {
      const validId = typeof msg.id === 'string' || Number.isSafeInteger(msg.id);
      if (!validId) {
        const wait = writeFrame({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: id must be a string or safe integer' },
        });
        if (wait) await wait;
        return;
      }
    }

    if (isNotification && (msg.method.startsWith('notifications/') || msg.method === 'initialized')) {
      return;
    }

    if (msg.method === 'ping' && !isNotification) {
      const wait = writeFrame({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (wait) await wait;
      return;
    }

    try {
      const resp = await client.mcpRequest(msg);
      if (!isNotification && resp) {
        const wait = writeFrame(resp);
        if (wait) await wait;
      }
    } catch (err) {
      errOut.write(`[ultrathink-decision-desk] upstream error: ${err?.message || String(err)}\n`);
      if (!isNotification) {
        const wait = writeFrame({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: `Upstream MCP gateway error: ${err?.message || String(err)}` },
        });
        if (wait) await wait;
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
          updateInputFlow();
          pump();
          maybeFinish();
        });
      inFlight.add(task);
    }
    updateInputFlow();
    maybeFinish();
  }

  function enqueueLine(line) {
    if (closed || outputClosed) return;
    bridge.emit('line', line);
    if (closed || outputClosed) return;
    if (exceedsMaxLineBytes(line)) {
      writeFrame(OVERSIZED_FRAME_ERROR);
      return;
    }
    if (queue.length >= MAX_QUEUE_DEPTH) {
      const trimmed = line.trim();
      if (!trimmed) return;
      let reqId = null;
      try {
        const msg = JSON.parse(trimmed);
        if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
          if (typeof msg.method === 'string' && !('id' in msg)) return; // JSON-RPC 2.0 notification: MUST NOT reply
          if (typeof msg.id === 'string' || Number.isSafeInteger(msg.id)) reqId = msg.id;
        }
      } catch { /* fall through with id: null */ }
      writeFrame({
        jsonrpc: '2.0',
        id: reqId,
        error: { code: -32000, message: 'Bridge overloaded: pending request queue cap exceeded' },
      });
      return;
    }
    queue.push(line);
    pump();
  }

  function onData(chunk) {
    if (closed || outputClosed) return;
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk);
    let offset = 0;
    const len = buf.length;
    while (offset < len) {
      if (closed || outputClosed) return;
      const nlIdx = buf.indexOf(0x0a, offset);
      if (droppingOversized) {
        if (nlIdx === -1) return;
        droppingOversized = false;
        offset = nlIdx + 1;
        continue;
      }
      if (nlIdx === -1) {
        const segLen = len - offset;
        if (lineBytes + segLen > MAX_LINE_BYTES) {
          lineChunks = [];
          lineBytes = 0;
          droppingOversized = true;
          writeFrame(OVERSIZED_FRAME_ERROR);
          return;
        }
        const seg = offset === 0 ? buf : Buffer.from(buf.subarray(offset));
        lineChunks.push(seg);
        lineBytes += segLen;
        return;
      }
      // Found LF delimiter at nlIdx
      let lineEnd = nlIdx;
      if (lineEnd > offset && buf[lineEnd - 1] === 0x0d) {
        lineEnd--;
      } else if (lineEnd === offset && lineChunks.length > 0) {
        const last = lineChunks[lineChunks.length - 1];
        if (last.length > 0 && last[last.length - 1] === 0x0d) {
          lineChunks[lineChunks.length - 1] = last.subarray(0, last.length - 1);
          lineBytes--;
        }
      }
      const segLen = lineEnd - offset;
      if (lineBytes + segLen > MAX_LINE_BYTES) {
        lineChunks = [];
        lineBytes = 0;
        writeFrame(OVERSIZED_FRAME_ERROR);
        offset = nlIdx + 1;
        continue;
      }
      let line;
      if (lineChunks.length === 0) {
        line = buf.toString('utf8', offset, lineEnd);
      } else {
        if (segLen > 0) lineChunks.push(buf.subarray(offset, lineEnd));
        line = Buffer.concat(lineChunks, lineBytes + segLen).toString('utf8');
        lineChunks = [];
        lineBytes = 0;
      }
      offset = nlIdx + 1;
      enqueueLine(line);
    }
  }

  function emitCloseOnce() {
    if (closed) return;
    closed = true;
    detach(input, 'data', onData);
    detach(input, 'end', onEnd);
    detach(input, 'close', onEnd);
    bridge.emit('close');
  }

  function onEnd() {
    if (inputEnded) return;
    inputEnded = true;
    if (droppingOversized) {
      droppingOversized = false;
    } else if (lineBytes > 0) {
      const last = lineChunks[lineChunks.length - 1];
      if (last && last.length > 0 && last[last.length - 1] === 0x0d) {
        lineChunks[lineChunks.length - 1] = last.subarray(0, last.length - 1);
        lineBytes--;
      }
      const line = Buffer.concat(lineChunks, lineBytes).toString('utf8');
      lineChunks = [];
      lineBytes = 0;
      enqueueLine(line);
    } else {
      lineChunks = [];
    }
    emitCloseOnce();
    pump();
    maybeFinish();
  }

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onEnd);

  bridge.close = function close() {
    if (closed) return;
    inputEnded = true;
    lineChunks = [];
    lineBytes = 0;
    droppingOversized = false;
    input.pause?.();
    emitCloseOnce();
    pump();
    maybeFinish();
  };

  bridge.pause = function pause() {
    userPaused = true;
    if (!inputPaused) {
      inputPaused = true;
      input.pause?.();
    }
    return bridge;
  };

  bridge.resume = function resume() {
    userPaused = false;
    updateInputFlow();
    return bridge;
  };

  Object.defineProperty(bridge, 'drained', { value: drained, enumerable: false });
  return bridge;
}
