export interface LittleFigHardware {
  device?: string;
  gpu?: string | null;
  gpu_vram_gb?: number | null;
  cpu_cores?: number | null;
  cpu_name?: string | null;
  ram_total_gb?: number;
  ram_available_gb?: number;
  ram_used_pct?: number;
  torch_version?: string;
}

export interface LittleFigHealth {
  status: string;
  version?: string;
  platform?: { os?: string; python?: string; arch?: string };
  hardware?: LittleFigHardware;
}

export interface LittleFigTrainingStatus {
  training: boolean;
  status?: string;
  run_id?: string | null;
  project_name?: string | null;
  model_id?: string | null;
  dataset?: string | null;
  output_dir?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  error?: string | null;
}

export interface LittleFigStartConfig {
  project_name: string;
  model_id: string;
  local_file?: string;
  dataset?: string;
  output_dir: string;
  tier: string;
  epochs: number;
  batch_size: number;
  gradient_accumulation_steps: number;
  learning_rate: number;
  max_seq_length: number;
  lora_r: number;
  lora_alpha: number;
  lora_dropout: number;
  memory_mode: string;
  use_pipeline: boolean;
  use_packing: boolean;
  activation_checkpointing: boolean;
}

export class LittleFigClient {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token = '') {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, '');
    this.token = token.trim();
  }

  private headers(extra?: HeadersInit): Headers {
    const headers = new Headers(extra);
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`);
    return headers;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.baseUrl) throw new Error('Enter the Little Fig server URL.');
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: this.headers(init.headers),
        signal: init.signal ?? controller.signal,
      });
      const raw = await response.text();
      let data: any = {};
      try { data = raw ? JSON.parse(raw) : {}; } catch { data = { detail: raw }; }
      if (!response.ok) {
        const detail = data?.detail || data?.error || `HTTP ${response.status}`;
        throw new Error(String(detail));
      }
      return data as T;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Little Fig did not respond within 15 seconds.');
      }
      throw error;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  health() {
    return this.request<LittleFigHealth>('/api/health');
  }

  trainingStatus() {
    return this.request<LittleFigTrainingStatus>('/api/train/status');
  }

  logs() {
    return this.request<{ logs: string[]; count: number }>('/api/logs?tail=150');
  }

  async uploadDataset(file: File): Promise<{ path: string; filename: string; size: number }> {
    const form = new FormData();
    form.append('file', file);
    return this.request<{ path: string; filename: string; size: number }>('/api/upload', { method: 'POST', body: form });
  }

  startTraining(config: LittleFigStartConfig) {
    return this.request<{ status: string; run_id: string; output_dir: string }>('/api/train/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
  }
}
