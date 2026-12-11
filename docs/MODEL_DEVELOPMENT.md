# Outerflow Model Development Workspace

The Model Development workspace is part of the existing Outerflow application. It is not a separate product or project-specific studio. It provides one control surface for training runs associated with different projects while keeping each project's ownership, repository and artifacts separate.

## Little Fig research-engine connection

The first backend integration is Little Fig's Fig Engine. Outerflow talks to Little Fig's local HTTP API; the Python model loading and training always execute on the machine where Little Fig is running.

Default API URL:

```text
http://127.0.0.1:8888
```

Start Little Fig in the Python environment that has its training dependencies installed:

```bash
pip install -e ".[train]"
little_fig
```

Then open Outerflow's Model Development workspace from the brain-circuit icon in its top bar. Test the connection, select the project, choose a JSONL/JSON dataset, configure the Fig Engine run and start training. The dataset file is uploaded to the Little Fig host before the run begins.

For a dataset already present on the Little Fig host, enter its path instead of uploading it. A Hugging Face dataset ID is also accepted.

## Remote engine access

The API can be reached from another machine, but do not expose it publicly without access controls. Set a long random token before starting Little Fig:

Linux/macOS:

```bash
export LITTLE_FIG_STUDIO_TOKEN="replace-with-a-long-random-secret"
little_fig
```

PowerShell:

```powershell
$env:LITTLE_FIG_STUDIO_TOKEN = "replace-with-a-long-random-secret"
little_fig
```

Enter the configured token in Outerflow and set the API URL to the trusted endpoint. The token protects training start/status, logs and dataset upload. The health route remains available for connectivity and hardware discovery.

## Current integration scope

- Backend connectivity and basic hardware telemetry.
- Project metadata, model identifier and dataset upload/path selection.
- Fig Engine training tier, LoRA and core training configuration.
- Background run status, output path, failure details and recent logs.
- Assistant-only loss masking for chat-formatted data is implemented in Little Fig.
- Qwen3.5 target-module support is added to Little Fig's FigModel loader.

Training cancellation is intentionally not exposed in the UI: the current FigTrainer has no cooperative cancellation mechanism, and the existing stop route did not actually interrupt a running training loop.

Model evaluation is not yet automatically invoked by this workspace. FiberDraft's strict engineering evaluator remains a separate project-side validation step; a successful training run must not be represented as a successful engineering evaluation.
