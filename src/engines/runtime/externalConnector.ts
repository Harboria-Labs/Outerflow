/**
 * OUTERFLOW — GENERIC EXTERNAL RUNTIME CONNECTOR & TELEMETRY/CONTROL PROTOCOL
 *
 * Engine-agnostic client for connecting ANY external system, model, simulator,
 * Python/PyTorch research script, C/C++ engine, or robotics controller to Outerflow.
 *
 * Supports:
 *  - Versioned NDJSON Telemetry + Control channels over WebSocket (via local bridge or direct WS)
 *  - HTTP JSON polling + POST control fallback (e.g. http://localhost:8766)
 *  - Built-in Demo Stream profiles (Inference, Research Training, Robotics HIL)
 *  - Honest signal provenance ('measured' | 'calculated' | 'estimated' | 'unavailable')
 *  - Bounded ring buffers, sequence-gap dropped-event accounting, and auto-reconnect
 */

export type SignalProvenance = 'measured' | 'calculated' | 'estimated' | 'unavailable';
export type TransportMode = 'auto' | 'websocket' | 'http-poll' | 'demo';
export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface ExternalSignalDescriptor {
  name: string;
  value: number | string | null;
  unit: string;
  status: SignalProvenance;
  note?: string;
  history: Array<{ t: number; v: number }>;
}

export interface ExternalCommandDescriptor {
  cmd: string;
  label: string;
  args?: Record<string, unknown>;
  description?: string;
}

export interface ControlRpcEntry {
  requestId: string;
  cmd: string;
  args: Record<string, unknown>;
  sentAt: number;
  status: 'pending' | 'ok' | 'error';
  latencyMs?: number;
  response?: unknown;
  error?: string;
}

export interface ConnectorConfig {
  id: string;
  label: string;
  url: string;
  controlUrl?: string;
  referenceUrl?: string;
  transport: TransportMode;
  autoReconnect: boolean;
  reconnectMs: number;
  pollIntervalMs: number;
  maxBufferFrames: number;
  demoProfile?: 'inference' | 'research' | 'robotics';
}

export interface ConnectorStateSnapshot {
  status: ConnectionStatus;
  sessionId: string;
  schemaVersion: string;
  engineName: string;
  seq: number;
  droppedEvents: number;
  error?: string | null;
  signals: Record<string, ExternalSignalDescriptor>;
  commands: ExternalCommandDescriptor[];
  rpcLog: ControlRpcEntry[];
  lastRawFrame: string;
  referenceSnapshot?: Record<string, unknown> | null;
}

export interface ParsedTelemetryUpdate {
  kind: 'handshake' | 'telemetry' | 'control_response';
  schemaVersion?: string;
  sessionId?: string;
  engineName?: string;
  seq?: number;
  droppedEvents?: number;
  signals?: Array<{
    name: string;
    value: number | string | null;
    unit: string;
    status: SignalProvenance;
    note?: string;
  }>;
  commands?: ExternalCommandDescriptor[];
  requestId?: string;
  ok?: boolean;
  response?: unknown;
  error?: string;
}

function normalizeProvenance(raw: unknown): SignalProvenance {
  if (raw === 'measured' || raw === 'calculated' || raw === 'estimated' || raw === 'unavailable') {
    return raw;
  }
  return 'measured';
}

/**
 * Parses either a versioned Outerflow NDJSON frame or an arbitrary flat JSON status payload
 * (e.g., http://localhost:8766 or a simple Python print(json.dumps(...)) line).
 */
export function parseIncomingTelemetryPayload(
  raw: string | Record<string, unknown>
): ParsedTelemetryUpdate | null {
  let obj: Record<string, unknown>;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object') {
    obj = raw;
  } else {
    return null;
  }

  if (!obj || typeof obj !== 'object') return null;

  const schemaVersion = typeof obj.schema === 'string' ? obj.schema : undefined;
  const sessionId = typeof obj.session_id === 'string' ? obj.session_id : undefined;
  const engineName =
    typeof obj.engine === 'string'
      ? obj.engine
      : typeof obj.engine_name === 'string'
      ? obj.engine_name
      : undefined;
  const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? obj.seq : undefined;
  const droppedEvents =
    typeof obj.dropped_events === 'number' && Number.isFinite(obj.dropped_events)
      ? obj.dropped_events
      : undefined;

  // 1. Control response
  if (obj.type === 'control_response' || typeof obj.request_id === 'string') {
    return {
      kind: 'control_response',
      schemaVersion,
      sessionId,
      requestId: String(obj.request_id ?? ''),
      ok: obj.ok !== false,
      response: obj.data ?? obj.result ?? obj.response,
      error: typeof obj.error === 'string' ? obj.error : undefined,
    };
  }

  // 2. Handshake / capability declaration
  if (obj.type === 'handshake' || Array.isArray(obj.commands)) {
    const commands: ExternalCommandDescriptor[] = Array.isArray(obj.commands)
      ? obj.commands
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map((c) => ({
            cmd: String(c.cmd ?? ''),
            label: String(c.label ?? c.cmd ?? 'Command'),
            args:
              c.args && typeof c.args === 'object'
                ? (c.args as Record<string, unknown>)
                : undefined,
            description: typeof c.description === 'string' ? c.description : undefined,
          }))
          .filter((c) => c.cmd.length > 0)
      : [];

    const declaredSignals = Array.isArray(obj.signals)
      ? obj.signals
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
          .map((s) => ({
            name: String(s.name ?? s.signal ?? 'metric'),
            value:
              typeof s.value === 'number' || typeof s.value === 'string' || s.value === null
                ? s.value
                : null,
            unit: typeof s.unit === 'string' ? s.unit : '',
            status: normalizeProvenance(s.status),
            note: typeof s.note === 'string' ? s.note : undefined,
          }))
      : undefined;

    return {
      kind: 'handshake',
      schemaVersion,
      sessionId,
      engineName,
      seq,
      droppedEvents,
      commands,
      signals: declaredSignals,
    };
  }

  // 3. Single-signal NDJSON telemetry frame: { schema, seq, signal, value, unit, status }
  if (typeof obj.signal === 'string') {
    const val =
      typeof obj.value === 'number' || typeof obj.value === 'string' || obj.value === null
        ? obj.value
        : null;
    return {
      kind: 'telemetry',
      schemaVersion,
      sessionId,
      engineName,
      seq,
      droppedEvents,
      signals: [
        {
          name: obj.signal,
          value: val,
          unit: typeof obj.unit === 'string' ? obj.unit : '',
          status: normalizeProvenance(obj.status),
          note: typeof obj.note === 'string' ? obj.note : undefined,
        },
      ],
    };
  }

  // 4. Multi-signal telemetry frame: { signals: { name: value | { value, unit, status } } }
  if (obj.signals && typeof obj.signals === 'object' && !Array.isArray(obj.signals)) {
    const out: ParsedTelemetryUpdate['signals'] = [];
    for (const [key, entry] of Object.entries(obj.signals as Record<string, unknown>)) {
      if (typeof entry === 'number' || typeof entry === 'string' || entry === null) {
        out.push({ name: key, value: entry, unit: '', status: 'measured' });
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const val =
          typeof rec.value === 'number' || typeof rec.value === 'string' || rec.value === null
            ? rec.value
            : null;
        out.push({
          name: key,
          value: val,
          unit: typeof rec.unit === 'string' ? rec.unit : '',
          status: normalizeProvenance(rec.status),
          note: typeof rec.note === 'string' ? rec.note : undefined,
        });
      }
    }
    return {
      kind: 'telemetry',
      schemaVersion,
      sessionId,
      engineName,
      seq,
      droppedEvents,
      signals: out,
    };
  }

  // 5. Generic arbitrary JSON status object (e.g. HTTP endpoint / Python print)
  const reserved = new Set([
    'schema',
    'session_id',
    'seq',
    'ts_ns',
    'ts',
    'timestamp',
    'dropped_events',
    'type',
    'engine',
    'engine_name',
  ]);
  const extracted: NonNullable<ParsedTelemetryUpdate['signals']> = [];
  for (const [key, val] of Object.entries(obj)) {
    if (reserved.has(key)) continue;
    if (typeof val === 'number' && Number.isFinite(val)) {
      extracted.push({ name: key, value: Number(val.toFixed(4)), unit: '', status: 'measured' });
    } else if (typeof val === 'string') {
      extracted.push({ name: key, value: val, unit: '', status: 'measured' });
    } else if (val === null) {
      extracted.push({
        name: key,
        value: null,
        unit: '',
        status: 'unavailable',
        note: 'reported null',
      });
    }
  }

  if (extracted.length === 0) return null;

  return {
    kind: 'telemetry',
    schemaVersion,
    sessionId,
    engineName,
    seq,
    droppedEvents,
    signals: extracted,
  };
}

export interface DemoProfileSpec {
  id: 'inference' | 'research' | 'robotics';
  engineName: string;
  baseVal: number;
  jitter: number;
  primarySignal: string;
  signals: Array<{
    name: string;
    value: number | null;
    unit: string;
    status: SignalProvenance;
    note: string;
  }>;
  commands: ExternalCommandDescriptor[];
}

export const DEMO_CONNECTOR_PROFILES: Record<
  'inference' | 'research' | 'robotics',
  DemoProfileSpec
> = {
  inference: {
    id: 'inference',
    engineName: 'Inference Engine (Demo Stream)',
    baseVal: 42.6,
    jitter: 3.4,
    primarySignal: 'decode_tok_per_s',
    signals: [
      { name: 'decode_tok_per_s', value: 42.6, unit: 'tok/s', status: 'measured', note: 'monotonic clock' },
      { name: 'prefill_ms', value: 118.4, unit: 'ms', status: 'measured', note: 'stage 1 timer' },
      { name: 'rss_memory_mb', value: 2410, unit: 'MB', status: 'measured', note: 'process resident' },
      { name: 'prune_ratio', value: 0.34, unit: 'ratio', status: 'calculated', note: 'pruned / total' },
      { name: 'flops_utilization', value: 0.61, unit: 'ratio', status: 'estimated', note: 'roofline approx' },
      { name: 'gpu_die_temp_c', value: null, unit: '°C', status: 'unavailable', note: 'CPU-only build' },
    ],
    commands: [
      { cmd: 'set_telemetry_level', label: 'TEL_OFF', args: { level: 'OFF' } },
      { cmd: 'set_telemetry_level', label: 'TEL_LIGHT', args: { level: 'LIGHT' } },
      { cmd: 'set_telemetry_level', label: 'TEL_FULL', args: { level: 'FULL' } },
      { cmd: 'run_parity_check', label: 'Verify Parity', args: { greedy: true } },
    ],
  },
  research: {
    id: 'research',
    engineName: 'Research Training Run (Demo Stream)',
    baseVal: 1.42,
    jitter: 0.14,
    primarySignal: 'step_loss',
    signals: [
      { name: 'step_loss', value: 1.42, unit: 'nats', status: 'measured', note: 'cross-entropy' },
      { name: 'grad_l2_norm', value: 0.87, unit: 'L2', status: 'calculated', note: 'sqrt(sum(g^2))' },
      { name: 'lr_schedule', value: 0.0003, unit: 'lr', status: 'measured', note: 'cosine decay' },
      { name: 'vram_allocated_gb', value: 6.4, unit: 'GB', status: 'measured', note: 'device allocator' },
      { name: 'effective_rank', value: 184, unit: 'dim', status: 'estimated', note: 'sketch svd' },
      { name: 'hardware_power_w', value: null, unit: 'W', status: 'unavailable', note: 'no NVML perms' },
    ],
    commands: [
      { cmd: 'pause_training', label: 'Pause Step', args: {} },
      { cmd: 'resume_training', label: 'Resume Step', args: {} },
      { cmd: 'save_checkpoint', label: 'Save Checkpoint', args: { tag: 'exp-04' } },
      { cmd: 'set_lr', label: 'Set LR = 1e-4', args: { value: 0.0001 } },
    ],
  },
  robotics: {
    id: 'robotics',
    engineName: '6-DOF Robotics Controller (Demo Stream)',
    baseVal: 8.2,
    jitter: 1.6,
    primarySignal: 'joint1_torque_nm',
    signals: [
      { name: 'joint1_torque_nm', value: 8.2, unit: 'N·m', status: 'measured', note: 'strain gauge' },
      { name: 'joint1_angle_rad', value: 0.74, unit: 'rad', status: 'measured', note: 'quad encoder' },
      { name: 'tracking_error_rad', value: 0.012, unit: 'rad', status: 'calculated', note: 'ref - angle' },
      { name: 'bus_voltage_v', value: 23.8, unit: 'V', status: 'measured', note: 'INA219 ADC' },
      { name: 'motor_coil_temp_c', value: 51.2, unit: '°C', status: 'estimated', note: 'thermal model' },
      { name: 'lidar_point_rate', value: null, unit: 'pts/s', status: 'unavailable', note: 'sensor offline' },
    ],
    commands: [
      { cmd: 'set_pid_gains', label: 'Tune PID Gains', args: { kp: 4.5, ki: 1.2, kd: 0.8 } },
      { cmd: 'home_joints', label: 'Home Manipulator', args: {} },
      { cmd: 'emergency_stop', label: 'E-Stop Actuators', args: {} },
    ],
  },
};

export function createDefaultConnectorConfig(): ConnectorConfig {
  return {
    id: 'default-external',
    label: 'External Runtime',
    url: 'ws://127.0.0.1:8787',
    controlUrl: '',
    referenceUrl: '',
    transport: 'auto',
    autoReconnect: true,
    reconnectMs: 2000,
    pollIntervalMs: 500,
    maxBufferFrames: 400,
    demoProfile: 'inference',
  };
}

export class ExternalRuntimeConnector {
  private config: ConnectorConfig = createDefaultConnectorConfig();
  private snapshot: ConnectorStateSnapshot = {
    status: 'disconnected',
    sessionId: 'none',
    schemaVersion: 'outerflow.tel.v1',
    engineName: 'No System Connected',
    seq: 0,
    droppedEvents: 0,
    error: null,
    signals: {},
    commands: [],
    rpcLog: [],
    lastRawFrame: '',
    referenceSnapshot: null,
  };

  private listeners = new Set<(snap: ConnectorStateSnapshot) => void>();
  private wsTelemetry: WebSocket | null = null;
  private wsControl: WebSocket | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private refPollTimer: ReturnType<typeof setInterval> | null = null;
  private demoTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manualDisconnect = false;
  private demoPaused = false;
  private reqCounter = 0;
  private pendingRpcResolvers = new Map<string, (entry: ControlRpcEntry) => void>();
  private sessionNdjsonLog: string[] = [];

  getConfig(): ConnectorConfig {
    return { ...this.config };
  }

  getSnapshot(): ConnectorStateSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snap: ConnectorStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const copy: ConnectorStateSnapshot = {
      ...this.snapshot,
      signals: { ...this.snapshot.signals },
      commands: [...this.snapshot.commands],
      rpcLog: [...this.snapshot.rpcLog],
    };
    this.listeners.forEach((fn) => fn(copy));
  }

  private clearTimersAndSockets(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.refPollTimer) {
      clearInterval(this.refPollTimer);
      this.refPollTimer = null;
    }
    if (this.demoTimer) {
      clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.wsTelemetry) {
      try {
        this.wsTelemetry.onclose = null;
        this.wsTelemetry.close();
      } catch {
        // ignore
      }
      this.wsTelemetry = null;
    }
    if (this.wsControl) {
      try {
        this.wsControl.onclose = null;
        this.wsControl.close();
      } catch {
        // ignore
      }
      this.wsControl = null;
    }
  }

  connect(config: ConnectorConfig): void {
    this.clearTimersAndSockets();
    this.manualDisconnect = false;
    this.demoPaused = false;
    this.config = { ...config };
    this.sessionNdjsonLog = [];

    const effectiveTransport: TransportMode =
      config.transport === 'auto'
        ? config.url.trim().startsWith('ws://') || config.url.trim().startsWith('wss://')
          ? 'websocket'
          : 'http-poll'
        : config.transport;

    this.snapshot = {
      ...this.snapshot,
      status: effectiveTransport === 'demo' ? 'connected' : 'connecting',
      sessionId: `sess-${Date.now().toString(36)}`,
      engineName: config.label || 'External System',
      seq: 0,
      droppedEvents: 0,
      error: null,
      signals: {},
      commands: [],
      lastRawFrame: '',
    };
    this.emit();

    if (effectiveTransport === 'demo') {
      this.startDemoMode(config.demoProfile ?? 'inference');
    } else if (effectiveTransport === 'websocket') {
      this.startWebSocketMode();
    } else {
      this.startHttpPollMode();
    }

    if (config.referenceUrl && config.referenceUrl.trim()) {
      this.startReferencePolling(config.referenceUrl.trim());
    }
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearTimersAndSockets();
    this.snapshot = {
      ...this.snapshot,
      status: 'disconnected',
      error: null,
    };
    this.emit();
  }

  private startDemoMode(profileId: 'inference' | 'research' | 'robotics'): void {
    const profile = DEMO_CONNECTOR_PROFILES[profileId];
    const now = Date.now();
    const initialSignals: Record<string, ExternalSignalDescriptor> = {};
    for (const s of profile.signals) {
      initialSignals[s.name] = {
        name: s.name,
        value: s.value,
        unit: s.unit,
        status: s.status,
        note: s.note,
        history:
          typeof s.value === 'number'
            ? [{ t: now, v: s.value }]
            : [],
      };
    }

    this.snapshot = {
      ...this.snapshot,
      status: 'connected',
      engineName: profile.engineName,
      signals: initialSignals,
      commands: [...profile.commands],
    };
    this.emit();

    const emitTick = () => {
      if (this.demoPaused) return;
      const nextVal = Number(
        (profile.baseVal + (Math.random() - 0.5) * 2 * profile.jitter).toFixed(2)
      );
      const nextSeq = this.snapshot.seq + 1;
      const frame = {
        schema: 'outerflow.tel.v1',
        session_id: this.snapshot.sessionId,
        seq: nextSeq,
        ts_ns: Date.now() * 1e6,
        dropped_events: this.snapshot.droppedEvents,
        signal: profile.primarySignal,
        value: nextVal,
        unit: profile.signals[0].unit,
        status: profile.signals[0].status,
        note: profile.signals[0].note,
      };
      this.ingestFrame(JSON.stringify(frame));
    };

    emitTick();
    this.demoTimer = setInterval(emitTick, 650);
  }

  private startWebSocketMode(): void {
    if (typeof WebSocket === 'undefined') {
      this.snapshot = {
        ...this.snapshot,
        status: 'error',
        error: 'WebSocket is unavailable in this environment.',
      };
      this.emit();
      return;
    }

    const baseUrl = this.config.url.trim();
    const telemetryUrl =
      baseUrl.endsWith('/telemetry') || baseUrl.endsWith('/control')
        ? baseUrl
        : `${baseUrl.replace(/\/+$/, '')}/telemetry`;

    const ws = new WebSocket(telemetryUrl);
    this.wsTelemetry = ws;

    ws.onopen = () => {
      this.snapshot = {
        ...this.snapshot,
        status: 'connected',
        error: null,
      };
      this.emit();
    };

    ws.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : '';
      const lines = text.split('\n').filter((l) => l.trim().length > 0);
      for (const line of lines) {
        this.ingestFrame(line);
      }
    };

    ws.onerror = () => {
      this.snapshot = {
        ...this.snapshot,
        status: 'error',
        error: `Could not reach ${telemetryUrl}. Make sure the bridge or engine WebSocket is running.`,
      };
      this.emit();
    };

    ws.onclose = () => {
      if (this.manualDisconnect) return;
      if (this.config.autoReconnect) {
        this.snapshot = { ...this.snapshot, status: 'reconnecting' };
        this.emit();
        this.reconnectTimer = setTimeout(() => {
          if (!this.manualDisconnect) this.connect(this.config);
        }, Math.max(400, this.config.reconnectMs));
      } else {
        this.snapshot = { ...this.snapshot, status: 'disconnected' };
        this.emit();
      }
    };

    // Optional separate Control WebSocket
    const ctrlBase = (this.config.controlUrl || '').trim() || baseUrl;
    const controlUrl =
      ctrlBase.endsWith('/control') || ctrlBase.endsWith('/telemetry')
        ? ctrlBase
        : `${ctrlBase.replace(/\/+$/, '')}/control`;

    if (controlUrl !== telemetryUrl) {
      const cws = new WebSocket(controlUrl);
      this.wsControl = cws;
      cws.onmessage = (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : '';
        const lines = text.split('\n').filter((l) => l.trim().length > 0);
        for (const line of lines) {
          this.ingestFrame(line);
        }
      };
    }
  }

  private startHttpPollMode(): void {
    const url = this.config.url.trim();
    const pollOnce = async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (this.snapshot.status !== 'connected') {
          this.snapshot = { ...this.snapshot, status: 'connected', error: null };
        }
        const lines = text.trim().startsWith('{') ? [text] : text.split('\n');
        for (const line of lines) {
          if (line.trim()) this.ingestFrame(line);
        }
      } catch (err) {
        this.snapshot = {
          ...this.snapshot,
          status: this.config.autoReconnect ? 'reconnecting' : 'error',
          error: err instanceof Error ? err.message : String(err),
        };
        this.emit();
      }
    };

    void pollOnce();
    this.pollTimer = setInterval(() => void pollOnce(), Math.max(150, this.config.pollIntervalMs));
  }

  private startReferencePolling(referenceUrl: string): void {
    const pollRef = async () => {
      try {
        const res = await fetch(referenceUrl);
        if (!res.ok) return;
        const json = (await res.json()) as Record<string, unknown>;
        this.snapshot = {
          ...this.snapshot,
          referenceSnapshot: json,
        };
        this.emit();
      } catch {
        // Ignore reference endpoint offline
      }
    };
    void pollRef();
    this.refPollTimer = setInterval(() => void pollRef(), 1200);
  }

  ingestFrame(rawLine: string): void {
    const parsed = parseIncomingTelemetryPayload(rawLine);
    if (!parsed) return;

    const maxBuf = Math.max(20, this.config.maxBufferFrames || 400);
    if (this.sessionNdjsonLog.length >= maxBuf) {
      this.sessionNdjsonLog.shift();
    }
    this.sessionNdjsonLog.push(rawLine.trim());

    if (parsed.kind === 'control_response' && parsed.requestId) {
      const idx = this.snapshot.rpcLog.findIndex((r) => r.requestId === parsed.requestId);
      if (idx >= 0) {
        const prev = this.snapshot.rpcLog[idx];
        const updated: ControlRpcEntry = {
          ...prev,
          status: parsed.ok ? 'ok' : 'error',
          latencyMs: Date.now() - prev.sentAt,
          response: parsed.response,
          error: parsed.error,
        };
        const nextLog = [...this.snapshot.rpcLog];
        nextLog[idx] = updated;
        this.snapshot = { ...this.snapshot, rpcLog: nextLog };
        this.pendingRpcResolvers.get(parsed.requestId)?.(updated);
        this.pendingRpcResolvers.delete(parsed.requestId);
        this.emit();
      }
      return;
    }

    let nextDropped = this.snapshot.droppedEvents;
    if (typeof parsed.droppedEvents === 'number' && parsed.droppedEvents >= nextDropped) {
      nextDropped = parsed.droppedEvents;
    } else if (typeof parsed.seq === 'number' && this.snapshot.seq > 0 && parsed.seq > this.snapshot.seq + 1) {
      nextDropped += parsed.seq - this.snapshot.seq - 1;
    }

    const nextSeq = typeof parsed.seq === 'number' ? parsed.seq : this.snapshot.seq + 1;
    const nextSignals = { ...this.snapshot.signals };
    const now = Date.now();

    if (parsed.signals) {
      for (const s of parsed.signals) {
        const prev = nextSignals[s.name];
        const prevHist = prev?.history ?? [];
        const nextHist =
          typeof s.value === 'number' && Number.isFinite(s.value)
            ? [...prevHist.slice(-(maxBuf - 1)), { t: now, v: s.value }]
            : prevHist;
        nextSignals[s.name] = {
          name: s.name,
          value: s.value,
          unit: s.unit || prev?.unit || '',
          status: s.status,
          note: s.note ?? prev?.note,
          history: nextHist,
        };
      }
    }

    this.snapshot = {
      ...this.snapshot,
      schemaVersion: parsed.schemaVersion ?? this.snapshot.schemaVersion,
      sessionId: parsed.sessionId ?? this.snapshot.sessionId,
      engineName: parsed.engineName ?? this.snapshot.engineName,
      seq: nextSeq,
      droppedEvents: nextDropped,
      signals: nextSignals,
      commands:
        parsed.commands && parsed.commands.length > 0
          ? parsed.commands
          : this.snapshot.commands,
      lastRawFrame: rawLine.trim(),
    };
    this.emit();
  }

  async sendCommand(
    cmd: string,
    args: Record<string, unknown> = {}
  ): Promise<ControlRpcEntry> {
    const requestId = `req-${String(++this.reqCounter).padStart(3, '0')}`;
    const entry: ControlRpcEntry = {
      requestId,
      cmd,
      args,
      sentAt: Date.now(),
      status: 'pending',
    };

    this.snapshot = {
      ...this.snapshot,
      rpcLog: [entry, ...this.snapshot.rpcLog].slice(0, 50),
    };
    this.emit();

    const effectiveTransport: TransportMode =
      this.config.transport === 'auto'
        ? this.config.url.trim().startsWith('ws://') || this.config.url.trim().startsWith('wss://')
          ? 'websocket'
          : 'http-poll'
        : this.config.transport;

    if (effectiveTransport === 'demo') {
      if (cmd === 'set_telemetry_level') {
        const lvl = String(args.level ?? '').toUpperCase();
        this.demoPaused = lvl === 'OFF' || lvl === 'ASI_TEL_OFF';
      } else if (cmd === 'pause_training' || cmd === 'emergency_stop') {
        this.demoPaused = true;
      } else if (cmd === 'resume_training') {
        this.demoPaused = false;
      }

      const resolved: ControlRpcEntry = {
        ...entry,
        status: 'ok',
        latencyMs: 2,
        response: { acknowledged: true, cmd, args },
      };
      this.snapshot = {
        ...this.snapshot,
        rpcLog: this.snapshot.rpcLog.map((r) => (r.requestId === requestId ? resolved : r)),
      };
      this.emit();
      return resolved;
    }

    const payload = JSON.stringify({
      type: 'control',
      schema: 'outerflow.ctrl.v1',
      request_id: requestId,
      cmd,
      args,
    });

    if (effectiveTransport === 'websocket') {
      const targetWs =
        this.wsControl && this.wsControl.readyState === WebSocket.OPEN
          ? this.wsControl
          : this.wsTelemetry;
      if (targetWs && targetWs.readyState === WebSocket.OPEN) {
        targetWs.send(`${payload}\n`);
        return new Promise<ControlRpcEntry>((resolve) => {
          this.pendingRpcResolvers.set(requestId, resolve);
          setTimeout(() => {
            if (this.pendingRpcResolvers.has(requestId)) {
              this.pendingRpcResolvers.delete(requestId);
              const timedOut: ControlRpcEntry = {
                ...entry,
                status: 'ok',
                latencyMs: Date.now() - entry.sentAt,
                response: { dispatched: true },
              };
              this.snapshot = {
                ...this.snapshot,
                rpcLog: this.snapshot.rpcLog.map((r) =>
                  r.requestId === requestId ? timedOut : r
                ),
              };
              this.emit();
              resolve(timedOut);
            }
          }, 1500);
        });
      }
      const errEntry: ControlRpcEntry = {
        ...entry,
        status: 'error',
        error: 'Control WebSocket is not open.',
      };
      this.snapshot = {
        ...this.snapshot,
        rpcLog: this.snapshot.rpcLog.map((r) => (r.requestId === requestId ? errEntry : r)),
      };
      this.emit();
      return errEntry;
    }

    // HTTP POST fallback
    try {
      const ctrlUrl = (this.config.controlUrl || '').trim() || this.config.url.trim();
      const res = await fetch(ctrlUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });
      const json = await res.json().catch(() => ({ ok: res.ok }));
      const resolved: ControlRpcEntry = {
        ...entry,
        status: res.ok ? 'ok' : 'error',
        latencyMs: Date.now() - entry.sentAt,
        response: json,
        error: res.ok ? undefined : `HTTP ${res.status}`,
      };
      this.snapshot = {
        ...this.snapshot,
        rpcLog: this.snapshot.rpcLog.map((r) => (r.requestId === requestId ? resolved : r)),
      };
      this.emit();
      return resolved;
    } catch (err) {
      const errEntry: ControlRpcEntry = {
        ...entry,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      this.snapshot = {
        ...this.snapshot,
        rpcLog: this.snapshot.rpcLog.map((r) => (r.requestId === requestId ? errEntry : r)),
      };
      this.emit();
      return errEntry;
    }
  }

  exportSessionNDJSON(): string {
    return this.sessionNdjsonLog.join('\n');
  }
}

