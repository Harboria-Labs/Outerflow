import { describe, expect, it } from 'vitest';
import {
  DEMO_CONNECTOR_PROFILES,
  ExternalRuntimeConnector,
  createDefaultConnectorConfig,
  parseIncomingTelemetryPayload,
} from '../engines/runtime/externalConnector';

describe('Generic External Runtime Connector & Telemetry/Control Protocol', () => {
  it('parses versioned NDJSON frames with honest provenance and detects sequence gaps as dropped events', () => {
    const conn = new ExternalRuntimeConnector();
    conn.ingestFrame(
      JSON.stringify({
        schema: 'outerflow.tel.v1',
        session_id: 'sess-test',
        engine: 'Custom Engine X',
        seq: 10,
        signal: 'decode_tok_per_s',
        value: 44.2,
        unit: 'tok/s',
        status: 'measured',
      })
    );
    conn.ingestFrame(
      JSON.stringify({
        schema: 'outerflow.tel.v1',
        session_id: 'sess-test',
        seq: 13, // skipped 11 and 12 -> +2 dropped
        signal: 'gpu_temp',
        value: null,
        unit: '°C',
        status: 'unavailable',
        note: 'CPU-only build',
      })
    );

    const snap = conn.getSnapshot();
    expect(snap.engineName).toBe('Custom Engine X');
    expect(snap.seq).toBe(13);
    expect(snap.droppedEvents).toBe(2);
    expect(snap.signals.decode_tok_per_s.status).toBe('measured');
    expect(snap.signals.decode_tok_per_s.value).toBe(44.2);
    expect(snap.signals.gpu_temp.status).toBe('unavailable');
    expect(snap.signals.gpu_temp.value).toBeNull();
  });

  it('auto-extracts metrics from arbitrary flat JSON payloads (e.g. HTTP endpoints or Python scripts)', () => {
    const parsed = parseIncomingTelemetryPayload(
      JSON.stringify({ step_loss: 0.812, learning_rate: 0.0003, stage: 'train', optional: null })
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe('telemetry');
    expect(parsed?.signals?.length).toBe(4);
    expect(parsed?.signals?.find((s) => s.name === 'step_loss')?.value).toBeCloseTo(0.812, 3);
    expect(parsed?.signals?.find((s) => s.name === 'optional')?.status).toBe('unavailable');
  });

  it('runs demo mode across inference, research, and robotics profiles and correlates control commands', async () => {
    for (const profile of ['inference', 'research', 'robotics'] as const) {
      const conn = new ExternalRuntimeConnector();
      conn.connect({
        ...createDefaultConnectorConfig(),
        transport: 'demo',
        demoProfile: profile,
      });

      const snap = conn.getSnapshot();
      expect(snap.status).toBe('connected');
      expect(snap.commands.length).toBeGreaterThan(0);
      expect(Object.keys(snap.signals).length).toBe(
        DEMO_CONNECTOR_PROFILES[profile].signals.length
      );

      const firstCmd = snap.commands[0];
      const rpc = await conn.sendCommand(firstCmd.cmd, firstCmd.args ?? {});
      expect(rpc.status).toBe('ok');
      expect(rpc.requestId).toMatch(/^req-/);

      const ndjson = conn.exportSessionNDJSON();
      expect(ndjson.split('\n').length).toBeGreaterThanOrEqual(1);

      conn.disconnect();
      expect(conn.getSnapshot().status).toBe('disconnected');
    }
  });
});

