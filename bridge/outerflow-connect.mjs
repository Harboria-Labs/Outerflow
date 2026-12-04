#!/usr/bin/env node
/**
 * OUTERFLOW LOCAL BRIDGE (Zero-Dependency Node.js Relay)
 *
 * Connects ANY local headless engine, research script, simulator, or hardware host
 * (via stdio or Unix domain sockets) to Outerflow Studio over WebSocket + HTTP.
 *
 * Examples:
 *   node bridge/outerflow-connect.mjs -- ./asi-control-host
 *   node bridge/outerflow-connect.mjs --port 8787 -- python3 -u my_research_model.py
 *   node bridge/outerflow-connect.mjs --socket /tmp/engine.sock
 *   node bridge/outerflow-connect.mjs --telemetry-socket /tmp/tel.sock --control-socket /tmp/ctrl.sock
 */

import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const args = process.argv.slice(2);
let port = 8787;
let host = '127.0.0.1';
let singleSocketPath = '';
let telemetrySocketPath = '';
let controlSocketPath = '';
let maxBuffer = 256;
let childCmd = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--') {
    childCmd = args.slice(i + 1);
    break;
  }
  if (a === '--port' && args[i + 1] !== undefined) {
    const parsedPort = Number(args[++i]);
    if (!Number.isNaN(parsedPort) && parsedPort >= 0) {
      port = parsedPort;
    }
  } else if (a === '--host' && args[i + 1]) {
    host = args[++i];
  } else if (a === '--socket' && args[i + 1]) {
    singleSocketPath = args[++i];
  } else if (a === '--telemetry-socket' && args[i + 1]) {
    telemetrySocketPath = args[++i];
  } else if (a === '--control-socket' && args[i + 1]) {
    controlSocketPath = args[++i];
  } else if (a === '--max-buffer' && args[i + 1]) {
    maxBuffer = Math.max(32, Number(args[++i]) || 256);
  }
}

const telemetryClients = new Set();
const controlClients = new Set();
const recentRing = [];
let droppedEvents = 0;

let childProc = null;
let ctrlSockConn = null;

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer, onText, onClose) {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let maskKey = null;
    if (masked) {
      maskKey = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    const data = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (masked && maskKey) {
      for (let i = 0; i < data.length; i++) {
        data[i] ^= maskKey[i % 4];
      }
    }

    offset = cursor + payloadLen;

    if (opcode === 0x8) {
      onClose();
      break;
    } else if (opcode === 0x1 || opcode === 0x0) {
      onText(data.toString('utf8'));
    }
  }
  return buffer.subarray(offset);
}

function broadcastTelemetryLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  if (recentRing.length >= maxBuffer) {
    recentRing.shift();
    droppedEvents++;
  }
  recentRing.push(trimmed);

  const frame = encodeWsTextFrame(`${trimmed}\n`);
  for (const sock of telemetryClients) {
    if (!sock.writable || sock.destroyed) {
      telemetryClients.delete(sock);
      continue;
    }
    // Non-blocking: if socket backpressure buffer is high, drop for slow client rather than blocking engine
    if (sock.writableLength > 512 * 1024) {
      droppedEvents++;
      continue;
    }
    sock.write(frame);
  }
}

function forwardControlLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  if (childProc && childProc.stdin && childProc.stdin.writable) {
    childProc.stdin.write(`${trimmed}\n`);
    return;
  }
  if (ctrlSockConn && ctrlSockConn.writable) {
    ctrlSockConn.write(`${trimmed}\n`);
  }
}

function broadcastControlResponse(line) {
  const frame = encodeWsTextFrame(`${line.trim()}\n`);
  for (const sock of [...controlClients, ...telemetryClients]) {
    if (sock.writable && !sock.destroyed) {
      sock.write(frame);
    }
  }
}

// 1. Attach child process if `-- <cmd>` was provided
if (childCmd.length > 0) {
  console.log(`[outerflow-bridge] Spawning target: ${childCmd.join(' ')}`);
  childProc = spawn(childCmd[0], childCmd.slice(1), {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rlOut = readline.createInterface({ input: childProc.stdout });
  rlOut.on('line', (line) => {
    if (line.includes('"control_response"') || line.includes('"request_id"')) {
      broadcastControlResponse(line);
    } else {
      broadcastTelemetryLine(line);
    }
  });

  const rlErr = readline.createInterface({ input: childProc.stderr });
  rlErr.on('line', (line) => {
    console.error(`[target stderr] ${line}`);
  });

  childProc.on('exit', (code) => {
    console.log(`[outerflow-bridge] Target exited with code ${code}`);
  });
}

// 2. Attach Unix domain socket(s) if configured
const telPath = telemetrySocketPath || singleSocketPath;
if (telPath) {
  const telSock = net.createConnection(telPath, () => {
    console.log(`[outerflow-bridge] Connected telemetry Unix socket: ${telPath}`);
  });
  const rlTel = readline.createInterface({ input: telSock });
  rlTel.on('line', (line) => broadcastTelemetryLine(line));
  telSock.on('error', (err) => console.error(`[telemetry socket] ${err.message}`));
  if (!controlSocketPath && singleSocketPath) {
    ctrlSockConn = telSock;
  }
}

if (controlSocketPath) {
  ctrlSockConn = net.createConnection(controlSocketPath, () => {
    console.log(`[outerflow-bridge] Connected control Unix socket: ${controlSocketPath}`);
  });
  const rlCtrl = readline.createInterface({ input: ctrlSockConn });
  rlCtrl.on('line', (line) => broadcastControlResponse(line));
  ctrlSockConn.on('error', (err) => console.error(`[control socket] ${err.message}`));
}

// 3. HTTP + WebSocket Server
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        bridge: 'outerflow-connect',
        telemetryClients: telemetryClients.size,
        controlClients: controlClients.size,
        droppedEvents,
        targetCommand: childCmd.join(' ') || null,
        socketPath: telPath || null,
      })
    );
    return;
  }

  if (req.method === 'POST' && req.url === '/control') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      forwardControlLine(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, dispatched: true }));
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  res.end(recentRing.slice(-20).join('\n'));
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n')
  );

  const isControl = (req.url || '').includes('/control');
  const set = isControl ? controlClients : telemetryClients;
  set.add(socket);

  if (!isControl) {
    for (const line of recentRing.slice(-15)) {
      socket.write(encodeWsTextFrame(`${line}\n`));
    }
  }

  let rxBuf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    rxBuf = decodeWsFrames(
      Buffer.concat([rxBuf, chunk]),
      (text) => {
        for (const line of text.split('\n')) {
          if (line.trim()) forwardControlLine(line);
        }
      },
      () => socket.destroy()
    );
  });

  socket.on('close', () => set.delete(socket));
  socket.on('error', () => set.delete(socket));
});

server.listen(port, host, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`[outerflow-bridge] Listening on ws://${host}:${actualPort}`);
  console.log(`  Telemetry WS : ws://${host}:${actualPort}/telemetry`);
  console.log(`  Control WS   : ws://${host}:${actualPort}/control`);
  console.log(`  Health HTTP  : http://${host}:${actualPort}/health`);
});

function shutdownBridge() {
  if (childProc && !childProc.killed) {
    childProc.kill('SIGTERM');
  }
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', shutdownBridge);
process.on('SIGTERM', shutdownBridge);

