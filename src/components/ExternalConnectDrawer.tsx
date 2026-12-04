import React, { useMemo, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Download,
  Plug,
  Play,
  Send,
  Settings2,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import {
  createDefaultConnectorConfig,
  type ConnectorConfig,
  type ConnectorStateSnapshot,
  type ExternalRuntimeConnector,
  type SignalProvenance,
  type TransportMode,
} from '../engines/runtime/externalConnector';

interface ExternalConnectDrawerProps {
  open: boolean;
  onClose: () => void;
  connector: ExternalRuntimeConnector;
  snapshot: ConnectorStateSnapshot;
  pipeToStudioPlots: boolean;
  onTogglePipeToStudio: (v: boolean) => void;
  onOpenTelemetryPlots: () => void;
}

function provenanceBadgeStyle(status: SignalProvenance): {
  color: string;
  borderColor: string;
  bg: string;
} {
  if (status === 'measured') {
    return {
      color: '#34d399',
      borderColor: 'rgba(52, 211, 153, 0.45)',
      bg: 'rgba(52, 211, 153, 0.1)',
    };
  }
  if (status === 'calculated') {
    return {
      color: '#38bdf8',
      borderColor: 'rgba(56, 189, 248, 0.45)',
      bg: 'rgba(56, 189, 248, 0.1)',
    };
  }
  if (status === 'estimated') {
    return {
      color: '#fbbf24',
      borderColor: 'rgba(251, 191, 36, 0.45)',
      bg: 'rgba(251, 191, 36, 0.1)',
    };
  }
  return {
    color: '#94a3b8',
    borderColor: 'rgba(148, 163, 184, 0.3)',
    bg: 'rgba(148, 163, 184, 0.08)',
  };
}

export const ExternalConnectDrawer: React.FC<ExternalConnectDrawerProps> = ({
  open,
  onClose,
  connector,
  snapshot,
  pipeToStudioPlots,
  onTogglePipeToStudio,
  onOpenTelemetryPlots,
}) => {
  const [cfg, setCfg] = useState<ConnectorConfig>(() => createDefaultConnectorConfig());
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [selectedSignalName, setSelectedSignalName] = useState<string | null>(null);
  const [customCmd, setCustomCmd] = useState('set_telemetry_level');
  const [customArgsText, setCustomArgsText] = useState('{"level":"LIGHT"}');
  const [cmdParseError, setCmdParseError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const signalList = useMemo(() => Object.values(snapshot.signals), [snapshot.signals]);
  const activeSignal = useMemo(() => {
    if (selectedSignalName && snapshot.signals[selectedSignalName]) {
      return snapshot.signals[selectedSignalName];
    }
    return signalList.find((s) => s.history.length > 0) ?? signalList[0] ?? null;
  }, [selectedSignalName, snapshot.signals, signalList]);

  if (!open) return null;

  const isConnected =
    snapshot.status === 'connected' ||
    snapshot.status === 'connecting' ||
    snapshot.status === 'reconnecting';

  const handleConnect = () => {
    connector.connect(cfg);
  };

  const handleDemo = (profile: 'inference' | 'research' | 'robotics') => {
    const demoCfg: ConnectorConfig = {
      ...cfg,
      transport: 'demo',
      demoProfile: profile,
      label:
        profile === 'inference'
          ? 'Inference Engine (Demo)'
          : profile === 'research'
          ? 'Research Run (Demo)'
          : 'Robotics HIL (Demo)',
    };
    setCfg(demoCfg);
    connector.connect(demoCfg);
  };

  const handleSendCustomCommand = () => {
    if (!customCmd.trim()) return;
    try {
      const parsedArgs = customArgsText.trim()
        ? (JSON.parse(customArgsText) as Record<string, unknown>)
        : {};
      setCmdParseError(null);
      void connector.sendCommand(customCmd.trim(), parsedArgs);
    } catch (err) {
      setCmdParseError(err instanceof Error ? err.message : 'Invalid JSON arguments');
    }
  };

  const handleExportNdjson = () => {
    const text = connector.exportSessionNDJSON();
    if (!text) return;
    const blob = new Blob([text], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `outerflow-${snapshot.sessionId || 'session'}.ndjson`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const bridgeCommand = 'node bridge/outerflow-connect.mjs -- ./your_engine_or_python_script';

  const statusColor =
    snapshot.status === 'connected'
      ? '#34d399'
      : snapshot.status === 'reconnecting' || snapshot.status === 'connecting'
      ? '#fbbf24'
      : snapshot.status === 'error'
      ? '#fb7185'
      : '#94a3b8';

  const sparkPoints = (() => {
    if (!activeSignal || activeSignal.history.length < 2) return '';
    const vals = activeSignal.history.map((h) => h.v);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(1e-4, maxV - minV);
    return vals
      .map((v, i) => {
        const x = (i / (vals.length - 1)) * 280 + 4;
        const y = 52 - ((v - minV) / span) * 44;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  })();

  return (
    <section
      className="telemetry-drawer"
      aria-label="Connect External System & Telemetry Hub"
      style={{ borderTop: '1px solid var(--border-strong)' }}
    >
      {/* Header Row */}
      <div
        className="telemetry-header"
        style={{ gap: 8, flexWrap: 'wrap', height: 'auto', minHeight: 34, padding: '5px 12px' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Plug size={14} color={statusColor} />
          <span style={{ fontWeight: 600, fontSize: 11.5 }}>Connect External System</span>
          <span
            className="hierarchy-tag"
            style={{
              color: statusColor,
              border: `1px solid ${statusColor}`,
              background: 'transparent',
            }}
          >
            {snapshot.status.toUpperCase()}
          </span>
          <span style={{ fontSize: 10.5, color: '#94a3b8', fontFamily: 'var(--font-mono)' }}>
            {snapshot.engineName} · seq:{snapshot.seq} · dropped:{snapshot.droppedEvents}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`cat-pill ${pipeToStudioPlots ? 'active' : ''}`}
            onClick={() => onTogglePipeToStudio(!pipeToStudioPlots)}
            title="Stream numeric external signals directly into Outerflow Telemetry Plots"
          >
            <Activity size={10} style={{ display: 'inline', marginRight: 4 }} />
            Pipe to Plots {pipeToStudioPlots ? 'ON' : 'OFF'}
          </button>

          {pipeToStudioPlots && (
            <button
              type="button"
              className="cat-pill"
              onClick={onOpenTelemetryPlots}
              title="Open Outerflow Telemetry Plots Drawer"
            >
              View Plots
            </button>
          )}

          <button
            type="button"
            className={`cat-pill ${advancedOpen ? 'active' : ''}`}
            onClick={() => setAdvancedOpen((a) => !a)}
            title="Show manual transport, separate control URL, buffer & custom command config"
          >
            <Settings2 size={10} style={{ display: 'inline', marginRight: 4 }} />
            Advanced Config
          </button>

          <button
            type="button"
            className="cat-pill"
            onClick={handleExportNdjson}
            title="Download recorded session telemetry as .ndjson"
          >
            <Download size={10} style={{ display: 'inline', marginRight: 4 }} />
            NDJSON
          </button>

          <button
            type="button"
            className="mini-icon-btn"
            onClick={onClose}
            title="Close Connect Drawer"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Quick Simple Connect Bar */}
      <div
        style={{
          padding: '6px 12px',
          borderTop: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          background: 'rgba(255,255,255,0.015)',
        }}
      >
        <input
          type="text"
          className="input-text"
          style={{ width: 230, fontSize: 11 }}
          value={cfg.url}
          onChange={(e) => setCfg((c) => ({ ...c, url: e.target.value, transport: 'auto' }))}
          placeholder="ws://127.0.0.1:8787 or http://localhost:8766"
          aria-label="External Engine URL"
        />

        {!isConnected ? (
          <button
            type="button"
            className="top-btn primary"
            style={{ height: 25, padding: '0 10px' }}
            onClick={handleConnect}
          >
            <Play size={11} />
            <span>Connect</span>
          </button>
        ) : (
          <button
            type="button"
            className="top-btn"
            style={{ height: 25, padding: '0 10px', borderColor: '#fb7185', color: '#fda4af' }}
            onClick={() => connector.disconnect()}
          >
            <Square size={10} />
            <span>Disconnect</span>
          </button>
        )}

        <span className="hbar-sep" />

        <span style={{ fontSize: 10.5, color: '#94a3b8' }}>Try Demo:</span>
        <button
          type="button"
          className="cat-pill"
          onClick={() => handleDemo('inference')}
        >
          Inference Engine
        </button>
        <button
          type="button"
          className="cat-pill"
          onClick={() => handleDemo('research')}
        >
          Research Run
        </button>
        <button
          type="button"
          className="cat-pill"
          onClick={() => handleDemo('robotics')}
        >
          Robotics HIL
        </button>

        <button
          type="button"
          className="cat-pill"
          style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4 }}
          onClick={() => {
            void navigator.clipboard?.writeText(bridgeCommand);
            setCopiedCmd(true);
            setTimeout(() => setCopiedCmd(false), 1800);
          }}
          title={`Copy local bridge helper command: ${bridgeCommand}`}
        >
          {copiedCmd ? <Check size={10} color="#34d399" /> : <Copy size={10} />}
          <span>{copiedCmd ? 'Copied Bridge Cmd!' : 'Copy Local Bridge Cmd'}</span>
        </button>
      </div>

      {/* Expandable Manual / Advanced Configuration */}
      {advancedOpen && (
        <div
          style={{
            padding: '8px 12px',
            borderTop: '1px solid var(--border)',
            background: 'rgba(15, 23, 42, 0.55)',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
            gap: 8,
            fontSize: 11,
          }}
        >
          <div className="field-col">
            <label className="field-label">Transport Mode</label>
            <select
              className="input-select"
              value={cfg.transport}
              onChange={(e) =>
                setCfg((c) => ({ ...c, transport: e.target.value as TransportMode }))
              }
            >
              <option value="auto">Auto (WS or HTTP)</option>
              <option value="websocket">WebSocket (NDJSON)</option>
              <option value="http-poll">HTTP JSON Poll</option>
              <option value="demo">Built-In Demo Stream</option>
            </select>
          </div>

          <div className="field-col">
            <label className="field-label">Separate Control URL (Optional)</label>
            <input
              type="text"
              className="input-text"
              value={cfg.controlUrl ?? ''}
              onChange={(e) => setCfg((c) => ({ ...c, controlUrl: e.target.value }))}
              placeholder="ws://127.0.0.1:8787/control"
            />
          </div>

          <div className="field-col">
            <label className="field-label">Reference URL (Side-by-Side)</label>
            <input
              type="text"
              className="input-text"
              value={cfg.referenceUrl ?? ''}
              onChange={(e) => setCfg((c) => ({ ...c, referenceUrl: e.target.value }))}
              placeholder="http://localhost:8766"
            />
          </div>

          <div className="field-col">
            <label className="field-label">Poll (ms) / Buffer Limit</label>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                type="number"
                className="input-num"
                value={cfg.pollIntervalMs}
                min={100}
                max={10000}
                onChange={(e) =>
                  setCfg((c) => ({ ...c, pollIntervalMs: Number(e.target.value) || 500 }))
                }
                title="HTTP Poll Interval (ms)"
              />
              <input
                type="number"
                className="input-num"
                value={cfg.maxBufferFrames}
                min={50}
                max={5000}
                onChange={(e) =>
                  setCfg((c) => ({ ...c, maxBufferFrames: Number(e.target.value) || 400 }))
                }
                title="Bounded Ring Buffer Size"
              />
            </div>
          </div>

          <div className="field-col">
            <label className="field-label">Auto-Reconnect</label>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 26,
                color: '#cbd5e1',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={cfg.autoReconnect}
                onChange={(e) => setCfg((c) => ({ ...c, autoReconnect: e.target.checked }))}
              />
              <span>Reconnect every {cfg.reconnectMs}ms</span>
            </label>
          </div>
        </div>
      )}

      {snapshot.error && (
        <div className="error-banner" style={{ margin: '6px 12px 0 12px' }}>
          {snapshot.error}
        </div>
      )}

      {/* Main Split Body: Live Signals + Sparkline | Control Commands + RPC Log */}
      <div className="telemetry-body" style={{ height: 215 }}>
        {/* Left: Live Signal Cards + Inline Sparkline */}
        <div
          style={{
            flex: 1.5,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            overflowY: 'auto',
          }}
        >
          {signalList.length === 0 ? (
            <div
              style={{
                flex: 1,
                border: '1px dashed var(--border)',
                borderRadius: 7,
                padding: 14,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                gap: 6,
                color: '#94a3b8',
                fontSize: 11,
              }}
            >
              <div style={{ fontWeight: 600, color: '#e2e8f0' }}>
                Ready to connect any external model, engine, or script:
              </div>
              <div>
                • Paste a WebSocket or HTTP endpoint above and click <strong>Connect</strong>, or
              </div>
              <div>
                • Run locally:{' '}
                <code style={{ color: '#38bdf8' }}>{bridgeCommand}</code>
              </div>
              <div>• Or click any <strong>Try Demo</strong> button above to test immediately.</div>
            </div>
          ) : (
            <>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))',
                  gap: 6,
                }}
              >
                {signalList.map((sig) => {
                  const badge = provenanceBadgeStyle(sig.status);
                  const isSel = activeSignal?.name === sig.name;
                  return (
                    <button
                      key={sig.name}
                      type="button"
                      onClick={() => setSelectedSignalName(sig.name)}
                      style={{
                        textAlign: 'left',
                        padding: '6px 8px',
                        borderRadius: 7,
                        background: 'var(--bg-input)',
                        border: `1px solid ${isSel ? '#38bdf8' : 'var(--border)'}`,
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 3,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 4,
                        }}
                      >
                        <span
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: 10.5,
                            color: '#cbd5e1',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {sig.name}
                        </span>
                        <span
                          style={{
                            fontSize: 9,
                            fontFamily: 'var(--font-mono)',
                            textTransform: 'uppercase',
                            padding: '1px 4px',
                            borderRadius: 4,
                            color: badge.color,
                            background: badge.bg,
                            border: `1px solid ${badge.borderColor}`,
                          }}
                        >
                          {sig.status}
                        </span>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'baseline',
                          justifyContent: 'space-between',
                          gap: 6,
                        }}
                      >
                        <strong
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: 13,
                            color: sig.value === null ? '#64748b' : '#f8fafc',
                          }}
                        >
                          {sig.value === null ? 'N/A' : `${sig.value} ${sig.unit}`}
                        </strong>
                        {sig.note && (
                          <span style={{ fontSize: 9.5, color: '#64748b' }}>{sig.note}</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {activeSignal && sparkPoints && (
                <div
                  style={{
                    background: 'var(--bg-input)',
                    border: '1px solid var(--border)',
                    borderRadius: 7,
                    padding: '4px 8px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 10,
                      color: '#94a3b8',
                    }}
                  >
                    <span>
                      Waveform: <strong style={{ color: '#e2e8f0' }}>{activeSignal.name}</strong>
                    </span>
                    <span>{activeSignal.history.length} samples</span>
                  </div>
                  <svg viewBox="0 0 288 56" style={{ width: '100%', height: 52 }}>
                    <polyline
                      fill="none"
                      stroke="#38bdf8"
                      strokeWidth={1.8}
                      points={sparkPoints}
                    />
                  </svg>
                </div>
              )}
            </>
          )}
        </div>

        {/* Right: Auto-Discovered Commands + Custom Control Sender + RPC Log */}
        <div
          style={{
            flex: 1.05,
            minWidth: 240,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            overflowY: 'auto',
          }}
        >
          <div style={{ fontSize: 10.5, fontWeight: 600, color: '#cbd5e1' }}>
            Control Channel (Quick Actions &amp; Manual RPC)
          </div>

          {snapshot.commands.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {snapshot.commands.map((c) => (
                <button
                  key={`${c.cmd}-${c.label}`}
                  type="button"
                  className="cat-pill"
                  title={c.description || `${c.cmd}(${JSON.stringify(c.args ?? {})})`}
                  onClick={() => void connector.sendCommand(c.cmd, c.args ?? {})}
                >
                  {c.label}
                </button>
              ))}
            </div>
          )}

          {/* Manual Command Input */}
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <input
              type="text"
              className="input-text"
              style={{ flex: 1, fontSize: 10.5 }}
              value={customCmd}
              onChange={(e) => setCustomCmd(e.target.value)}
              placeholder="command name"
            />
            <input
              type="text"
              className="input-text"
              style={{ flex: 1.2, fontSize: 10.5 }}
              value={customArgsText}
              onChange={(e) => setCustomArgsText(e.target.value)}
              placeholder='{"key":"val"}'
            />
            <button
              type="button"
              className="top-btn primary"
              style={{ height: 26, padding: '0 8px' }}
              onClick={handleSendCustomCommand}
              title="Send Control Command"
            >
              <Send size={11} />
            </button>
          </div>
          {cmdParseError && <div className="error-banner">{cmdParseError}</div>}

          <div
            className="console-box"
            style={{ flex: 1, maxHeight: 'none', fontSize: 10, color: '#cbd5e1' }}
          >
            {snapshot.rpcLog.length > 0 ? (
              snapshot.rpcLog.map((r) => (
                <div key={r.requestId} style={{ marginBottom: 3 }}>
                  <span style={{ color: '#38bdf8' }}>→ {r.requestId}</span> {r.cmd}(
                  {JSON.stringify(r.args)}){' '}
                  <span
                    style={{
                      color:
                        r.status === 'ok'
                          ? '#34d399'
                          : r.status === 'error'
                          ? '#fb7185'
                          : '#fbbf24',
                    }}
                  >
                    [{r.status}
                    {r.latencyMs !== undefined ? ` ${r.latencyMs}ms` : ''}]
                  </span>
                </div>
              ))
            ) : (
              <div style={{ color: '#64748b' }}>
                <Terminal size={10} style={{ display: 'inline', marginRight: 4 }} />
                Control RPC log ready.
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};

