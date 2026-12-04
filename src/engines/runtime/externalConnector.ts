/**
 * OUTERFLOW — GENERIC LIVE EXTERNAL RUNTIME CONNECTOR & TELEMETRY/CONTROL PROTOCOL
 *
 * 100% live, engine-agnostic client for connecting ANY external model, inference engine,
 * Python/PyTorch research script, C/C++ runtime, or robotics controller to Outerflow.
 *
 * Live Transports:
 *  - WebSocket (`ws://` / `wss://`) — versioned NDJSON Telemetry + separate Control RPC
 *  - Server-Sent Events (`EventSource`) — live streaming HTTP event endpoints
 *  - HTTP JSON / NDJSON Poll (`fetch`) + `POST` Control RPC
 *  - Side-by-side live Reference Endpoint polling (e.g., `http://localhost:8766`)
 */

export type SignalProvenance = 'measured' | 'calculated' | 'estimated' | 'unavailable';
export type TransportMode = 'auto' | 'websocket' | 'sse' | 'http-poll';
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

const SAVED_ENDPOINTS_KEY = 'outerflow-live-endpoints-v1';

function normalizeProvenance(raw: unknown): SignalProvenance {
  if (raw === 'measured' || raw === 'calculated' || raw === 'estimated' || raw === 'unavailable') {
    return raw;
  }
  return 'measured';
}

/**
 * Parses either a versioned Outerflow NDJSON frame or an arbitrary flat/1-level-nested
 * JSON status payload (e.g., `http://localhost:8766` or a Python `print(json.dumps(...))` line).
 * Never fabricates missing values.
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
    const out: NonNullable<ParsedTelemetryUpdate['signals']> = [];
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

  // 5. Generic arbitrary JSON status object (flattening 1-level nested objects cleanly)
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

  const pushPrimitive = (name: string, val: unknown) => {
    if (typeof val === 'number' && Number.isFinite(val)) {
      extracted.push({ name, value: Number(val.toFixed(4)), unit: '', status: 'measured' });
    } else if (typeof val === 'string') {
      extracted.push({ name, value: val, unit: '', status: 'measured' });
    } else if (val === null) {
      extracted.push({
        name,
        value: null,
        unit: '',
        status: 'unavailable',
        note: 'reported null',
      });
    }
  };

  for (const [key, val] of Object.entries(obj)) {
    if (reserved.has(key)) continue;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>)) {
        pushPrimitive(`${key}.${subKey}`, subVal);
      }
    } else {
      pushPrimitive(key, val);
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

export function createDefaultConnectorConfig(): ConnectorConfig {
  return {
    id: 'bridge-8787',
    label: 'Local Bridge :8787',
    url: 'ws://127.0.0.1:8787',
    controlUrl: '',
    referenceUrl: '',
    transport: 'auto',
    autoReconnect: true,
    reconnectMs: 2000,
    pollIntervalMs: 500,
    maxBufferFrames: 400,
  };
}

export function getDefaultSavedEndpoints(): ConnectorConfig[] {
  return [
    createDefaultConnectorConfig(),
    {
      id: 'http-8766',
      label: 'HTTP Server :8766',
      url: 'http://localhost:8766',
      controlUrl: '',
      referenceUrl: '',
      transport: 'http-poll',
      autoReconnect: true,
      reconnectMs: 2000,
      pollIntervalMs: 500,
      maxBufferFrames: 400,
    },
  ];
}

export function loadSavedConnectorProfiles(): ConnectorConfig[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return getDefaultSavedEndpoints();
    }
    const raw = window.localStorage.getItem(SAVED_ENDPOINTS_KEY);
    if (!raw) return getDefaultSavedEndpoints();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return getDefaultSavedEndpoints();
    }
    return parsed as ConnectorConfig[];
  } catch {
    return getDefaultSavedEndpoints();
  }
}

export function saveConnectorProfiles(profiles: ConnectorConfig[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SAVED_ENDPOINTS_KEY, JSON.stringify(profiles));
  } catch {
    // ignore quota errors
  }
}

/**
 * Performs a real live reachability & latency check against a WebSocket or HTTP endpoint.
 */
export async function probeEndpoint(
  url: string
): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
  const started = Date.now();
  const trimmed = url.trim();
  if (!trimmed) {
    return { ok: false, latencyMs: 0, detail: 'URL is empty.' };
  }

  let checkUrl = trimmed;
  if (trimmed.startsWith('ws://')) {
    checkUrl = `http://${trimmed.slice(5).replace(/\/(telemetry|control).*$/, '')}/health`;
  } else if (trimmed.startsWith('wss://')) {
    checkUrl = `https://${trimmed.slice(6).replace(/\/(telemetry|control).*$/, '')}/health`;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(checkUrl, { signal: controller.signal });
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return { ok: false, latencyMs, detail: `HTTP ${res.status} from ${checkUrl}` };
    }
    const text = await res.text().catch(() => '');
    return {
      ok: true,
      latencyMs,
      detail: text ? `Reachable (${latencyMs}ms): ${text.slice(0, 120)}` : `Reachable (${latencyMs}ms)`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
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
  private eventSource: EventSource | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private refPollTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manualDisconnect = false;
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      try {
        this.eventSource.close();
      } catch {
        // ignore
      }
      this.eventSource = null;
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

  private resolveTransport(config: ConnectorConfig): 'websocket' | 'sse' | 'http-poll' {
    if (config.transport !== 'auto') return config.transport;
    const u = config.url.trim().toLowerCase();
    if (u.startsWith('ws://') || u.startsWith('wss://')) return 'websocket';
    if (u.includes('/events') || u.includes('/sse') || u.includes('/stream')) return 'sse';
    return 'http-poll';
  }

  connect(config: ConnectorConfig): void {
    this.clearTimersAndSockets();
    this.manualDisconnect = false;
    this.config = { ...config };
    this.sessionNdjsonLog = [];

    const effectiveTransport = this.resolveTransport(config);

    this.snapshot = {
      ...this.snapshot,
      status: 'connecting',
      sessionId: `sess-${Date.now().toString(36)}`,
      engineName: config.label || config.url,
      seq: 0,
      droppedEvents: 0,
      error: null,
      signals: {},
      commands: [],
      lastRawFrame: '',
    };
    this.emit();

    if (effectiveTransport === 'websocket') {
      this.startWebSocketMode();
    } else if (effectiveTransport === 'sse') {
      this.startSseMode();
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

  private buildWsChannelUrl(baseUrl: string, defaultSuffix: '/telemetry' | '/control'): string {
    const trimmed = baseUrl.trim().replace(/\/+$/, '');
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname === '' || parsed.pathname === '/') {
        return `${trimmed}${defaultSuffix}`;
      }
      return trimmed;
    } catch {
      return `${trimmed}${defaultSuffix}`;
    }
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

    const telemetryUrl = this.buildWsChannelUrl(this.config.url, '/telemetry');
    const ws = new WebSocket(telemetryUrl);
    this.wsTelemetry = ws;

    ws.onopen = () => {
      this.snapshot = {
        ...this.snapshot,
        status: 'connected',
        error: null,
      };
      this.emit();

      // Request capabilities handshake on open
      try {
        ws.send(
          `${JSON.stringify({
            type: 'control',
            schema: 'outerflow.ctrl.v1',
            request_id: `req-init-${Date.now()}`,
            cmd: 'handshake',
            args: {},
          })}\n`
        );
      } catch {
        // ignore if engine telemetry channel is read-only
      }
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
        error: `Could not reach ${telemetryUrl}. Start your engine or run: node bridge/outerflow-connect.mjs -- ./your_engine`,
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

    // Separate Control WebSocket channel
    const ctrlBase = (this.config.controlUrl || '').trim() || this.config.url;
    const controlUrl = this.buildWsChannelUrl(ctrlBase, '/control');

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

  private startSseMode(): void {
    if (typeof EventSource === 'undefined') {
      this.snapshot = {
        ...this.snapshot,
        status: 'error',
        error: 'EventSource (SSE) is unavailable in this environment.',
      };
      this.emit();
      return;
    }

    const url = this.config.url.trim();
    const es = new EventSource(url);
    this.eventSource = es;

    es.onopen = () => {
      this.snapshot = { ...this.snapshot, status: 'connected', error: null };
      this.emit();
    };

    es.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : '';
      for (const line of text.split('\n')) {
        if (line.trim()) this.ingestFrame(line);
      }
    };

    es.onerror = () => {
      if (this.manualDisconnect) return;
      this.snapshot = {
        ...this.snapshot,
        status: this.config.autoReconnect ? 'reconnecting' : 'error',
        error: `SSE stream error on ${url}`,
      };
      this.emit();
    };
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
          this.emit();
        }
        const trimmed = text.trim();
        if (!trimmed) return;
        const lines = trimmed.startsWith('{') && !trimmed.includes('\n{') ? [trimmed] : trimmed.split('\n');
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
        // Ignore offline reference endpoint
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
    } else if (
      typeof parsed.seq === 'number' &&
      this.snapshot.seq > 0 &&
      parsed.seq > this.snapshot.seq + 1
    ) {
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

    const effectiveTransport = this.resolveTransport(this.config);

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
        error: 'Control WebSocket is not connected.',
      };
      this.snapshot = {
        ...this.snapshot,
        rpcLog: this.snapshot.rpcLog.map((r) => (r.requestId === requestId ? errEntry : r)),
      };
      this.emit();
      return errEntry;
    }

    // HTTP POST Control RPC (used for http-poll and sse modes)
    try {
      const baseCtrl = (this.config.controlUrl || '').trim();
      const ctrlUrl =
        baseCtrl ||
        (this.config.url.trim().endsWith('/control')
          ? this.config.url.trim()
          : `${this.config.url.trim().replace(/\/+$/, '')}/control`);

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
