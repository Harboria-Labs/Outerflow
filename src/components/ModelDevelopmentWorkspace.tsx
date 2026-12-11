import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity, AlertCircle, BrainCircuit, Check, CircleDot,
  Cpu, Database, ExternalLink, FileJson2, HardDrive, LoaderCircle, Play,
  RefreshCw, Server, ShieldCheck, SlidersHorizontal, X,
} from 'lucide-react';
import {
  LittleFigClient,
  type LittleFigHealth,
  type LittleFigTrainingStatus,
} from '../engines/runtime/littleFigClient';

interface ModelDevelopmentWorkspaceProps {
  onClose: () => void;
}

const DEFAULT_MODEL = 'huihui-ai/Huihui-Qwen3.5-0.8B-abliterated';

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  return value < 1024 * 1024
    ? `${(value / 1024).toFixed(1)} KB`
    : `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function statusLabel(status?: string): string {
  const labels: Record<string, string> = {
    idle: 'Ready', starting: 'Starting', loading_model: 'Loading model',
    loading_dataset: 'Preparing dataset', training: 'Training',
    completed: 'Completed', failed: 'Failed',
  };
  return labels[status ?? 'idle'] ?? status ?? 'Ready';
}

export const ModelDevelopmentWorkspace: React.FC<ModelDevelopmentWorkspaceProps> = ({ onClose }) => {
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:8888');
  const [token, setToken] = useState('');
  const [health, setHealth] = useState<LittleFigHealth | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const [checking, setChecking] = useState(false);
  const [projectName, setProjectName] = useState('FiberDraft (personal project)');
  const [modelId, setModelId] = useState(DEFAULT_MODEL);
  const [datasetFile, setDatasetFile] = useState<File | null>(null);
  const [datasetPath, setDatasetPath] = useState('');
  const [hubDataset, setHubDataset] = useState('');
  const [outputDir, setOutputDir] = useState('./checkpoints/fibredraft');
  const [tier, setTier] = useState('streaming_lora');
  const [epochs, setEpochs] = useState(3);
  const [batchSize, setBatchSize] = useState(1);
  const [gradientAccumulation, setGradientAccumulation] = useState(1);
  const [learningRate, setLearningRate] = useState('0.0001');
  const [sequenceLength, setSequenceLength] = useState(4096);
  const [loraRank, setLoraRank] = useState(16);
  const [loraAlpha, setLoraAlpha] = useState(32);
  const [memoryMode, setMemoryMode] = useState('fast');
  const [usePipeline, setUsePipeline] = useState(true);
  const [usePacking, setUsePacking] = useState(false);
  const [activationCheckpointing, setActivationCheckpointing] = useState(true);
  const [status, setStatus] = useState<LittleFigTrainingStatus | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [actionError, setActionError] = useState('');
  const [starting, setStarting] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const client = useMemo(() => new LittleFigClient(baseUrl, token), [baseUrl, token]);
  const connected = health?.status === 'ok';
  const busy = Boolean(status?.training) || starting;
  const activeStatus = status?.status ?? (status?.training ? 'training' : 'idle');

  const refresh = useCallback(async (showSpinner = false) => {
    if (showSpinner) setChecking(true);
    try {
      const nextHealth = await client.health();
      setHealth(nextHealth);
      setConnectionError('');
      const [nextStatus, nextLogs] = await Promise.all([
        client.trainingStatus(),
        client.logs(),
      ]);
      setStatus(nextStatus);
      setLogs(nextLogs.logs ?? []);
      setLastUpdated(new Date());
    } catch (error) {
      setHealth(null);
      setConnectionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (showSpinner) setChecking(false);
    }
  }, [client]);

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    const timer = window.setInterval(() => { void refresh(false); }, 2500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const handleStart = async () => {
    setActionError('');
    setStarting(true);
    try {
      if (!connected) await refresh(true);
      let localFile = datasetPath.trim();
      if (datasetFile) {
        const uploaded = await client.uploadDataset(datasetFile);
        localFile = uploaded.path;
      }
      if (!localFile && !hubDataset.trim()) {
        throw new Error('Choose a JSONL/JSON dataset file, enter a path on the Little Fig machine, or provide a Hugging Face dataset ID.');
      }
      const run = await client.startTraining({
        project_name: projectName.trim() || 'Untitled project',
        model_id: modelId.trim(),
        ...(localFile ? { local_file: localFile } : { dataset: hubDataset.trim() }),
        output_dir: outputDir.trim(),
        tier,
        epochs,
        batch_size: batchSize,
        gradient_accumulation_steps: usePipeline ? 1 : gradientAccumulation,
        learning_rate: Number(learningRate),
        max_seq_length: sequenceLength,
        lora_r: loraRank,
        lora_alpha: loraAlpha,
        lora_dropout: 0.05,
        memory_mode: memoryMode,
        use_pipeline: usePipeline,
        use_packing: usePacking,
        activation_checkpointing: activationCheckpointing,
      });
      setStatus((current) => ({
        ...(current ?? { training: true }),
        training: true,
        status: 'starting',
        run_id: run.run_id,
        project_name: projectName,
        model_id: modelId,
        output_dir: run.output_dir,
        error: null,
      }));
      setDatasetFile(null);
      await refresh(false);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setStarting(false);
    }
  };

  const hardware = health?.hardware;

  return (
    <section className="model-workspace" aria-label="Outerflow model development workspace">
      <header className="model-workspace-header">
        <div className="model-workspace-title">
          <div className="model-workspace-mark"><BrainCircuit size={18} /></div>
          <div>
            <div className="model-workspace-eyebrow">OUTERFLOW / WORKSPACE</div>
            <h1>Model Development</h1>
            <p>Train and evaluate project models through connected research engines.</p>
          </div>
        </div>
        <div className="model-workspace-header-actions">
          <span className={connected ? 'model-status-pill online' : 'model-status-pill'}>
            <CircleDot size={9} /> {connected ? 'Little Fig connected' : 'Engine offline'}
          </span>
          <button type="button" className="model-icon-button" onClick={() => void refresh(true)} title="Refresh engine status" disabled={checking}>
            <RefreshCw size={15} className={checking ? 'model-spin' : ''} />
          </button>
          <button type="button" className="model-icon-button" onClick={onClose} title="Return to Outerflow">
            <X size={17} />
          </button>
        </div>
      </header>

      <div className="model-workspace-scroll">
        <div className="model-workspace-grid">
          <div className="model-main-column">
            <section className="model-panel">
              <div className="model-panel-heading">
                <div className="model-heading-icon"><Database size={15} /></div>
                <div><h2>Project and dataset</h2><p>Choose the project and the approved source data for this training run.</p></div>
              </div>
              <div className="model-form-grid">
                <label className="model-field model-field-wide">
                  <span>Project</span>
                  <input value={projectName} onChange={(e) => setProjectName(e.target.value)} placeholder="Project name" />
                  <small>Project association only. Outerflow does not imply ownership.</small>
                </label>
                <label className="model-field model-field-wide">
                  <span>Base model / Hugging Face ID</span>
                  <input value={modelId} onChange={(e) => setModelId(e.target.value)} placeholder="organization/model" required />
                </label>
                <label className="model-field model-field-wide">
                  <span>Upload dataset <em>.jsonl or .json</em></span>
                  <input type="file" accept=".jsonl,.json,application/json" onChange={(e) => setDatasetFile(e.target.files?.[0] ?? null)} />
                  {datasetFile && <small className="model-file-selected"><FileJson2 size={12} /> {datasetFile.name} · {formatBytes(datasetFile.size)}</small>}
                </label>
                <div className="model-or-divider"><span>OR USE A FILE ALREADY ON THE ENGINE MACHINE</span></div>
                <label className="model-field model-field-wide">
                  <span>Dataset path</span>
                  <input value={datasetPath} onChange={(e) => setDatasetPath(e.target.value)} placeholder="/path/on/little-fig-machine/train.jsonl" />
                </label>
                <label className="model-field model-field-wide">
                  <span>Hugging Face dataset ID <em>optional</em></span>
                  <input value={hubDataset} onChange={(e) => setHubDataset(e.target.value)} placeholder="e.g. organization/dataset" />
                </label>
                <label className="model-field model-field-wide">
                  <span>Output directory on engine machine</span>
                  <input value={outputDir} onChange={(e) => setOutputDir(e.target.value)} placeholder="./checkpoints/project-name" />
                </label>
              </div>
            </section>

            <section className="model-panel">
              <div className="model-panel-heading">
                <div className="model-heading-icon"><SlidersHorizontal size={15} /></div>
                <div><h2>Training configuration</h2><p>These settings are passed to Little Fig's FigTrainingConfig.</p></div>
              </div>
              <div className="model-form-grid three">
                <label className="model-field"><span>Training tier</span>
                  <select value={tier} onChange={(e) => setTier(e.target.value)}>
                    <option value="streaming_lora">Streaming LoRA</option>
                    <option value="auto">Automatic selection</option>
                    <option value="lisa">LISA</option>
                    <option value="mezo">MeZO</option>
                    <option value="lomo">LOMO</option>
                  </select>
                </label>
                <label className="model-field"><span>Epochs</span><input type="number" min={1} max={100} value={epochs} onChange={(e) => setEpochs(Number(e.target.value))} /></label>
                <label className="model-field"><span>Batch size</span><input type="number" min={1} max={64} value={batchSize} onChange={(e) => setBatchSize(Number(e.target.value))} /></label>
                <label className="model-field"><span>Gradient accumulation</span><input type="number" min={1} max={128} value={usePipeline ? 1 : gradientAccumulation} disabled={usePipeline} onChange={(e) => setGradientAccumulation(Number(e.target.value))} /><small>{usePipeline ? 'FigPipeline updates each batch; accumulation is fixed at 1.' : 'Micro-batches accumulated before each optimizer step.'}</small></label>
                <label className="model-field"><span>Learning rate</span><input type="number" min="0.000001" max="0.1" step="0.00001" value={learningRate} onChange={(e) => setLearningRate(e.target.value)} /></label>
                <label className="model-field"><span>Sequence length</span>
                  <select value={sequenceLength} onChange={(e) => setSequenceLength(Number(e.target.value))}>
                    <option value={1024}>1,024</option><option value={2048}>2,048</option><option value={4096}>4,096</option><option value={8192}>8,192</option><option value={16384}>16,384</option>
                  </select>
                </label>
                <label className="model-field"><span>LoRA rank</span><input type="number" min={1} max={256} value={loraRank} onChange={(e) => setLoraRank(Number(e.target.value))} /></label>
                <label className="model-field"><span>LoRA alpha</span><input type="number" min={1} max={512} value={loraAlpha} onChange={(e) => setLoraAlpha(Number(e.target.value))} /></label>
                <label className="model-field"><span>Memory mode</span>
                  <select value={memoryMode} onChange={(e) => setMemoryMode(e.target.value)}>
                    <option value="fast">Fast</option><option value="figcache">FigCache</option><option value="lowram">Low RAM</option>
                  </select>
                </label>
              </div>
              <div className="model-toggle-row">
                <label><input type="checkbox" checked={usePipeline} onChange={(e) => setUsePipeline(e.target.checked)} /> Use FigPipeline when GPU is available</label>
                <label><input type="checkbox" checked={activationCheckpointing} onChange={(e) => setActivationCheckpointing(e.target.checked)} /> Activation checkpointing</label>
                <label><input type="checkbox" checked={usePacking} onChange={(e) => setUsePacking(e.target.checked)} /> Sequence packing</label>
              </div>
            </section>

            <div className="model-run-row">
              <div className="model-run-note">
                <ShieldCheck size={15} />
                <span>Training runs on the connected Little Fig machine. Nothing is executed in the browser.</span>
              </div>
              <button type="button" onClick={() => void handleStart()} className="model-run-button" disabled={!connected || busy || !modelId.trim()}>
                {busy ? <LoaderCircle size={15} className="model-spin" /> : <Play size={14} fill="currentColor" />}
                {busy ? 'Training in progress' : 'Start training'}
              </button>
            </div>
            {actionError && <div className="model-error"><AlertCircle size={14} /> {actionError}</div>}
            {status?.error && activeStatus === 'failed' && <div className="model-error"><AlertCircle size={14} /> {status.error}</div>}
          </div>

          <aside className="model-side-column">
            <section className="model-panel engine-panel">
              <div className="model-panel-heading">
                <div className="model-heading-icon"><Server size={15} /></div>
                <div><h2>Research engine</h2><p>Little Fig / Fig Engine</p></div>
              </div>
              <label className="model-field">
                <span>Engine API URL</span>
                <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://127.0.0.1:8888" />
              </label>
              <label className="model-field">
                <span>Studio access token <em>optional</em></span>
                <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="LITTLE_FIG_STUDIO_TOKEN" autoComplete="off" />
              </label>
              <button type="button" className="model-secondary-button" onClick={() => void refresh(true)} disabled={checking}>
                {checking ? <LoaderCircle size={13} className="model-spin" /> : <Activity size={13} />} Test connection
              </button>
              {connected ? (
                <div className="model-health-good"><Check size={13} /> Engine API reachable · v{health?.version ?? 'unknown'}</div>
              ) : (
                <div className="model-health-error"><AlertCircle size={13} /> {connectionError || 'Start Little Fig and test the connection.'}</div>
              )}
              <div className="model-small-note">Keep the engine on a trusted machine/network. For remote access, set a token with <code>LITTLE_FIG_STUDIO_TOKEN</code> before exposing the API.</div>
            </section>

            <section className="model-panel">
              <div className="model-panel-heading">
                <div className="model-heading-icon"><Cpu size={15} /></div>
                <div><h2>Engine hardware</h2><p>Reported by Little Fig</p></div>
              </div>
              <div className="model-metric-list">
                <div><span><Cpu size={13} /> Compute</span><strong>{hardware?.gpu || hardware?.device || '—'}</strong></div>
                <div><span><HardDrive size={13} /> GPU memory</span><strong>{hardware?.gpu_vram_gb ? `${hardware.gpu_vram_gb.toFixed(1)} GB` : '—'}</strong></div>
                <div><span><Database size={13} /> Available RAM</span><strong>{hardware?.ram_available_gb != null ? `${hardware.ram_available_gb.toFixed(1)} / ${hardware.ram_total_gb?.toFixed(1) ?? '?'} GB` : '—'}</strong></div>
                <div><span><Activity size={13} /> RAM usage</span><strong>{hardware?.ram_used_pct != null ? `${hardware.ram_used_pct.toFixed(0)}%` : '—'}</strong></div>
                <div><span>PyTorch</span><strong>{hardware?.torch_version || '—'}</strong></div>
              </div>
              <div className="model-hardware-foot">{hardware?.cpu_name || 'Waiting for engine status'}{hardware?.cpu_cores ? ` · ${hardware.cpu_cores} CPU cores` : ''}</div>
            </section>

            <section className="model-panel model-run-status">
              <div className="model-panel-heading">
                <div className="model-heading-icon"><Activity size={15} /></div>
                <div><h2>Current run</h2><p>Live status from the training process</p></div>
              </div>
              <div className="model-run-status-line">
                <span className={status?.training ? 'model-run-dot active' : 'model-run-dot'} />
                <strong>{statusLabel(activeStatus)}</strong>
                <span className="model-run-id">{status?.run_id ? `#${status.run_id}` : 'No run ID'}</span>
              </div>
              {status?.model_id && <div className="model-status-detail"><span>Model</span><strong>{status.model_id}</strong></div>}
              {status?.output_dir && <div className="model-status-detail"><span>Output</span><strong title={status.output_dir}>{status.output_dir}</strong></div>}
              {status?.started_at && <div className="model-status-detail"><span>Started</span><strong>{new Date(status.started_at).toLocaleString()}</strong></div>}
              {status?.finished_at && <div className="model-status-detail"><span>Finished</span><strong>{new Date(status.finished_at).toLocaleString()}</strong></div>}
              {lastUpdated && <div className="model-hardware-foot">Last update {lastUpdated.toLocaleTimeString()}</div>}
            </section>
          </aside>
        </div>

        <section className="model-panel model-logs-panel">
          <div className="model-panel-heading">
            <div className="model-heading-icon"><Activity size={15} /></div>
            <div><h2>Engine output</h2><p>Latest Little Fig logs · refreshes automatically</p></div>
            <button type="button" className="model-log-refresh" onClick={() => void refresh(false)}><RefreshCw size={12} /> Refresh</button>
          </div>
          <div className="model-log-window">
            {logs.length ? logs.map((line, index) => (
              <div className="model-log-line" key={`${index}-${line}`}>
                <span className={line.includes('✗') ? 'log-fail' : line.includes('✓') ? 'log-success' : 'log-neutral'}>{line}</span>
              </div>
            )) : <div className="model-log-empty">No engine logs yet. Connect Little Fig to view runtime output here.</div>}
          </div>
        </section>

        <footer className="model-workspace-footer">
          <span>OUTERFLOW MODEL DEVELOPMENT</span>
          <span><ExternalLink size={11} /> Little Fig remains an independent research engine.</span>
        </footer>
      </div>
    </section>
  );
};

export default ModelDevelopmentWorkspace;
