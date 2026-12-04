// @ts-expect-error Vitest runs in Node; browser tsconfig omits @types/node
import http from 'node:http';
// @ts-expect-error Vitest runs in Node; browser tsconfig omits @types/node
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ExternalRuntimeConnector,
  createDefaultConnectorConfig,
  getDefaultSavedEndpoints,
  loadSavedConnectorProfiles,
  parseIncomingTelemetryPayload,
  probeEndpoint,
  saveConnectorProfiles,
} from '../engines/runtime/externalConnector';

interface NodeIncomingReq {
  method?: string;
  url?: string;
  on(event: 'data', cb: (chunk: string | Uint8Array) => void): void;
  on(event: 'end', cb: () => void): void;
}

interface NodeServerRes {
  setHeader(name: string, value: string): void;
  writeHead(statusCode: number, headers?: Record<string, string>): void;
  end(body?: string): void;
}

interface NodeHttpServer {
  listen(port: number, host: string, cb: () => void): void;
  address(): { port: number } | string | null;
  close(cb: () => void): void;
}

function closeHttpServer(server: NodeHttpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('ExternalRuntimeConnector (100% Live)', () => {
  const activeConnectors: ExternalRuntimeConnector[] = [];

  afterEach(() => {
    while (activeConnectors.length > 0) {
      activeConnectors.pop()?.disconnect();
    }
  });

  it('parses versioned outerflow.tel.v1 telemetry and flattens 1-level nested JSON', () => {
    const parsed = parseIncomingTelemetryPayload({
      schema: 'outerflow.tel.v1',
      seq: 42,
      signals: {
        reward: { value: 0.912, unit: 'score', status: 'measured' },
        loss: { value: 0.044, unit: 'ce', status: 'calculated' },
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe('telemetry');
    expect(parsed?.seq).toBe(42);
    const byName = new Map((parsed?.signals ?? []).map((s) => [s.name, s]));
    expect(byName.get('reward')).toMatchObject({
      value: 0.912,
      unit: 'score',
      status: 'measured',
    });
    expect(byName.get('loss')).toMatchObject({
      value: 0.044,
      unit: 'ce',
      status: 'calculated',
    });

    const nested = parseIncomingTelemetryPayload({
      metrics: {
        step_ms: 11.4,
        status: 'ok',
      },
    });
    expect(nested?.kind).toBe('telemetry');
    const nestedMap = new Map((nested?.signals ?? []).map((s) => [s.name, s]));
    expect(nestedMap.get('metrics.step_ms')).toMatchObject({
      value: 11.4,
      status: 'measured',
    });
    expect(nestedMap.get('metrics.status')).toMatchObject({
      value: 'ok',
      status: 'measured',
    });
  });

  it('parses handshake and control_response envelopes', () => {
    const handshake = parseIncomingTelemetryPayload(
      JSON.stringify({
        type: 'handshake',
        engine: 'asi-control-host',
        commands: [{ cmd: 'set_param', label: 'Set Parameter', description: 'Update parameter' }],
      })
    );

    expect(handshake).toMatchObject({
      kind: 'handshake',
      engineName: 'asi-control-host',
    });
    expect(handshake?.commands).toHaveLength(1);
    expect(handshake?.commands?.[0].cmd).toBe('set_param');

    const rpcReply = parseIncomingTelemetryPayload({
      type: 'control_response',
      request_id: 'req_123',
      ok: true,
      result: { applied: true },
    });

    expect(rpcReply).toMatchObject({
      kind: 'control_response',
      requestId: 'req_123',
      ok: true,
      response: { applied: true },
    });
  });

  it('stores and loads live saved endpoint profiles without any demo entries', () => {
    const defaults = getDefaultSavedEndpoints();
    expect(defaults.length).toBeGreaterThan(0);
    expect(defaults.every((p) => (p.transport as string) !== 'demo')).toBe(true);

    const custom = {
      ...createDefaultConnectorConfig(),
      id: 'live-custom-1',
      label: 'My Live Engine',
      url: 'http://127.0.0.1:9911/telemetry',
      transport: 'http-poll' as const,
    };

    const store = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    };

    try {
      saveConnectorProfiles([custom]);
      const loaded = loadSavedConnectorProfiles();
      expect(loaded).toHaveLength(1);
      expect(loaded[0].id).toBe('live-custom-1');
      expect(loaded[0].url).toBe('http://127.0.0.1:9911/telemetry');
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it('connects to a live HTTP server in http-poll mode, receives live telemetry, tracks sequence gaps, and sends live RPC commands', async () => {
    let seqCounter = 0;
    const receivedCommands: Array<Record<string, unknown>> = [];

    const server: NodeHttpServer = http.createServer((req: NodeIncomingReq, res: NodeServerRes) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, engine: 'test-live-http' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/control') {
        let body = '';
        req.on('data', (chunk) => {
          body += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
        });
        req.on('end', () => {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          receivedCommands.push(parsed);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'control_response',
              request_id: parsed.request_id,
              ok: true,
              result: { echoed: parsed.cmd },
            })
          );
        });
        return;
      }

      if (req.url !== '/telemetry') {
        res.writeHead(404);
        res.end();
        return;
      }

      seqCounter += seqCounter === 1 ? 3 : 1; // Deliberate gap on second poll to verify droppedEvents
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          schema: 'outerflow.tel.v1',
          seq: seqCounter,
          signals: {
            thrust: { value: 420 + seqCounter, unit: 'N', status: 'measured' },
          },
        })
      );
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Expected TCP address');
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const probe = await probeEndpoint(`${baseUrl}/health`);
      expect(probe.ok).toBe(true);

      const connector = new ExternalRuntimeConnector();
      activeConnectors.push(connector);

      connector.connect({
        ...createDefaultConnectorConfig(),
        label: 'Live Test HTTP Engine',
        url: `${baseUrl}/telemetry`,
        controlUrl: `${baseUrl}/control`,
        transport: 'http-poll',
        pollIntervalMs: 50,
      });

      await waitForCondition(() => connector.getSnapshot().seq >= 4);

      const snap = connector.getSnapshot();
      expect(snap.status).toBe('connected');
      expect(Number(snap.signals.thrust?.value)).toBeGreaterThanOrEqual(421);
      expect(snap.droppedEvents).toBeGreaterThanOrEqual(2);

      const rpcEntry = await connector.sendCommand('set_throttle', { target: 0.85 });
      expect(rpcEntry.status).toBe('ok');
      expect(rpcEntry.requestId).toBeTruthy();
      expect(receivedCommands).toHaveLength(1);
      expect(receivedCommands[0]).toMatchObject({
        cmd: 'set_throttle',
        args: { target: 0.85 },
        request_id: rpcEntry.requestId,
      });

      connector.disconnect();
      expect(connector.getSnapshot().status).toBe('disconnected');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('spawns bridge/outerflow-connect.mjs with --port 0, relays live stdio telemetry, and forwards /control', async () => {
    const childScript = `
      let seq = 1;
      console.log(JSON.stringify({ schema: 'outerflow.tel.v1', seq: seq++, signals: { gpu_temp: { value: 64.5, unit: 'C', provenance: 'measured' } } }));
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        for (const line of chunk.split('\\n')) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          console.log(JSON.stringify({ type: 'control_response', request_id: cmd.request_id, ok: true, result: { got: cmd.cmd } }));
        }
      });
      setInterval(() => {
        console.log(JSON.stringify({ schema: 'outerflow.tel.v1', seq: seq++, signals: { gpu_temp: { value: 65.0, unit: 'C', provenance: 'measured' } } }));
      }, 100);
    `;

    const bridge = spawn('node', ['bridge/outerflow-connect.mjs', '--port', '0', '--', 'node', '-e', childScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let boundPort = 0;

    bridge.stdout.setEncoding('utf8');
    bridge.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      const match = stdoutBuf.match(/Listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {
        boundPort = Number(match[1]);
      }
    });

    try {
      await waitForCondition(() => boundPort > 0, 5000);

      const healthRes = await fetch(`http://127.0.0.1:${boundPort}/health`);
      expect(healthRes.ok).toBe(true);
      const health = (await healthRes.json()) as { ok: boolean; bridge: string; targetCommand: string | null };
      expect(health.ok).toBe(true);
      expect(health.bridge).toBe('outerflow-connect');
      expect(health.targetCommand).toContain('node -e');

      let telBody = '';
      const telDeadline = Date.now() + 5000;
      while (Date.now() < telDeadline) {
        const telRes = await fetch(`http://127.0.0.1:${boundPort}/`);
        telBody = await telRes.text();
        if (telBody.includes('gpu_temp')) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(telBody).toContain('gpu_temp');

      const ctrlRes = await fetch(`http://127.0.0.1:${boundPort}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schema: 'outerflow.ctrl.v1',
          request_id: 'bridge_req_1',
          cmd: 'ping_engine',
          args: {},
        }),
      });
      expect(ctrlRes.ok).toBe(true);
      const ctrlJson = (await ctrlRes.json()) as { ok: boolean; dispatched: boolean };
      expect(ctrlJson).toEqual({ ok: true, dispatched: true });
    } finally {
      bridge.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          bridge.kill('SIGKILL');
          resolve();
        }, 1500);
        bridge.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });
});
