# Worker

The Image Endpoint's Worker (terms in `../GLOSSARY.md`). ADR 0009 and ADR 0011 say how it is
declared and deployed.

Two rules the files don't show:

- `requirements.txt` must not list `runpod`: a deploy copies in the `runpod` package of the `rp`
  command that runs it, so the Worker gets the version in `pins.env`, which both ways of deploying
  install.
- Change a pin only in `pins.env`; CI and the commands below read it from there.

## Tests

Run them from this folder (`worker/`) with [uv](https://docs.astral.sh/uv/); no GPU is needed.
They use the versions in `pins.env`, so what is tested is what is deployed:

```sh
set -a; . ./pins.env; set +a
uv run --no-project --python "$PYTHON_VERSION" --with torch --with pillow --with "runpod==$RUNPOD_VERSION" python -m unittest test_handler
```

In PowerShell, read the pins as under Deploying by hand and use `$PYTHON_VERSION` and `$RUNPOD_VERSION`.
On Windows and macOS this installs CPU PyTorch. On Linux it would install the much larger CUDA
build; to avoid that, do as `.github/workflows/worker.yml` does: install CPU `torch` from
`https://download.pytorch.org/whl/cpu` into a virtual environment first, then the rest from PyPI.
Passing that index to `uv run` instead fails, because uv then takes `certifi` from it too, and the
version there is too old for `runpod`.

Make the `Worker` workflow's `check-worker` job a required check in the `main` ruleset, for
ADR 0005's reason: every commit on `main` has then passed the Worker's tests.

The tests cannot send an input that isn't an object: Runpod's runtime decides what reaches the
function (ADR 0009).

## The paper-cut adapter

The Worker can attach a LoRA adapter, trained by the Owner on FLUX.1-dev with ostris ai-toolkit,
that draws flat red traditional Chinese paper-cuts (jianzhi). The `IMAGE_ADAPTER` line near the
top of `handler.py` switches it; to switch, edit that line and deploy.

The adapter's file is not in git. It is published on Hugging Face at
[zihanNo1/flux-1-dev-lora-jianzhi](https://huggingface.co/zihanNo1/flux-1-dev-lora-jianzhi), under
the FLUX.1 [dev] Non-Commercial License, and a copy is on the training network volume. A deploy with
the adapter on must have it at `worker/adapters/<ADAPTER_FILE>`, where git ignores it and the
allow-list uploads it with the code. If it is missing or wrong, Workers stop at start; fix the file
and deploy again, or deploy with `IMAGE_ADAPTER` set to `false`.

### The "jianzhi style" rewrite

The adapter only gives a flat red paper-cut when the prompt reads in the form it was tested with,
so while it is loaded the Worker rewrites a prompt that contains the phrase "jianzhi style" before
the pipeline sees it:

```
a cat on a sofa, jianzhi style
-> jianzhi style, red Chinese paper-cut of a cat on a sofa, plain white background
```

## Deploying the Endpoint

The Owner deploys the Endpoint by starting the `Deploy endpoint` workflow. The manual
`rp flash deploy` below is a fallback for when GitHub Actions is unavailable.

Once per account, in the Runpod console, create a secret named `hf_token` holding a Hugging Face
token whose account has accepted the FLUX.1-dev licence.

Pick a newer runtime tag only on purpose, by editing `pins.env`: tags are listed on Docker Hub as
`runpod/queue-gpu:py<PYTHON_VERSION>-<tag>`.

### The Deploy endpoint workflow

Actions tab, `Deploy endpoint`, Run workflow. Its inputs:

- `sha`: a full 40-character commit SHA to deploy, for a rollback or a chosen commit; leave it
  empty for the current head of `main`. A commit from before this workflow has no `pins.env`, and
  the run refuses it: deploy such a commit by hand, as
  [Deploying by hand](#deploying-by-hand-fallback) says.
- `dry_run` (default off): do every check and build the upload without changing anything on
  Runpod. Turn it on to see that a deploy would succeed before making it.
- `allow_new_endpoint` (default off): deploy even when the checks say the Endpoint's id would
  change, for a deliberate rename. The run summary then names the new Endpoint id: change the web
  pod's `RUNPOD_ENDPOINT_ID` and the repository variable `RUNPOD_ENDPOINT_ID` to it, or the web app
  keeps sending Jobs to the deleted Endpoint.

One-time setup:

- The repository variable `RUNPOD_ENDPOINT_ID` holds the live Endpoint's id.
- The `production` environment's `RUNPOD_DEPLOY_API_KEY` secret, which Deploy web uses too,
  needs scopes that cover flash deploys: the GraphQL flash operations, templates, Endpoints and
  the upload URL. If a dry run or deploy fails on permissions, widen the key's scopes in the
  Runpod console.
- The paper-cut adapter's file, which git doesn't hold, so the run fetches it from its Hugging
  Face model repository:
  1. The file must be on the repository's `main` branch at the top level, under its exact
     `ADAPTER_FILE` name, uploaded with the web page's "Upload files" or
     `hf upload <owner>/<name> <path to the file> <ADAPTER_FILE>`.
  2. Create a fine-grained Hugging Face access token with only "Read access to contents" of that
     one repository. The repository is public, but the run refuses to start without a token.
  3. Set the repository variable `HF_JIANZHI_ADAPTOR_ID` to the repository's id, `<owner>/<name>`,
     and the `production` environment's secret `HF_JIANZHI_LORA_TOKEN` to the token.

  A run whose code doesn't switch the adapter on needs neither.

### Deploying by hand (fallback)

Install the `rp` command at the version in `pins.env`: `uv tool install runpod==<RUNPOD_VERSION>`
(or `pip install runpod==<RUNPOD_VERSION>`), then sign in with `rp login`. In PowerShell `rp` is
a built-in alias for `Remove-ItemProperty`, so type `runpod` instead: the same command under its
other name.

From this folder, first do by hand the checks the workflow makes, with `<id>` the repository
variable `RUNPOD_ENDPOINT_ID`:

1. `rp endpoint get <id>` shows an Endpoint named exactly `ENDPOINT_NAME`.
2. `rp flash env get default` (or the environment `App(...)` names) lists only that Endpoint,
   with that id. Any other Endpoint there would be deleted by the deploy.

If the adapter is switched on, put its file at `adapters/<ADAPTER_FILE>` in this folder first:
copy the Owner's copy there, or one downloaded from the Hugging Face repository (download
it elsewhere and copy only the file, since everything in `adapters/` is uploaded). Check its
SHA-256 (`sha256sum`, or `Get-FileHash` in PowerShell) is `ADAPTER_SHA256`. A deploy by hand needs
neither the repository variable nor the token.

Then deploy with the pins:

```sh
set -a; . ./pins.env; set +a
rp flash deploy --python-version "$PYTHON_VERSION"
```

`rp` reads `RUNPOD_RUNTIME_TAG` from the environment, which the first line sets. In PowerShell,
read the pins first (`Get-Content pins.env | ForEach-Object { $k,$v = $_ -split '=',2; Set-Variable $k $v }`),
then `$env:RUNPOD_RUNTIME_TAG = $RUNPOD_RUNTIME_TAG` and
`runpod flash deploy --python-version $PYTHON_VERSION`.

Afterwards, `rp endpoint list --name <ENDPOINT_NAME>` must show one Endpoint, with the id
`<id>`. If the id changed, change the web pod's `RUNPOD_ENDPOINT_ID` and the repository variable
`RUNPOD_ENDPOINT_ID` to the new one.

Leave the Endpoint's own init timeout unset in the console: it wins over the one the decorator
sends (ADR 0009).

## Why a Job failed

The Job's status (the console's Requests tab, or `/status/<job id>`) has the reason in `error`.
The Endpoint's Logs tab has it too:

- A refused Job (bad input) logs `Job refused: <reason>` at level `WARN`. The Job id isn't
  passed to the queue function, so the line's `requestId` is empty; a Worker runs one Job at a
  time, so Runpod's `Started.` line just before it carries the id.
- An exception while generating is logged by Runpod as `Captured Handler Exception`, with the
  Job id, the message and the traceback; the Job's `error` holds the same as JSON.
- FLUX failing to load at Worker start prints a traceback, and the Worker stops before taking a
  Job; Runpod starts another.
