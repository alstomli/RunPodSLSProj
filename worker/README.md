# Worker

The Worker: our code that Runpod runs to process Jobs for the Endpoint, generating Images with
FLUX.1-dev (terms in `../GLOSSARY.md`). It is declared with the `runpod` package's `App` and
`@app.queue` and deployed with `rp flash deploy` on Runpod's runtime container image; ADR 0009
says why.

## Layout

- `handler.py` the Worker's code: the App, the queue function `generate_image` (Endpoint
  `ENDPOINT_NAME`, `flux_dev_worker_v2`) with the Endpoint's settings, the init hook that loads
  FLUX once per Worker, and the checks on a Job's settings
- `requirements.txt` the Python libraries uploaded with the code; PyTorch comes from Runpod's
  container image and is left out of the upload. `runpod` must not be listed: a deploy copies in
  the `runpod` package of the `rp` command that runs it, so the Worker gets the version that
  step 1 of Deploying installs
- `.runpodignore` an allow-list, so a deploy uploads only `handler.py` and `requirements.txt`
- `pins.env` the pinned versions as `KEY=value` lines: `RUNPOD_VERSION`, `RUNPOD_RUNTIME_TAG` and
  `PYTHON_VERSION` (the Worker's). CI and the commands below read them from here, so change a pin
  only in this file. The allow-list keeps it out of a deploy's upload
- `test_handler.py` the handler's tests

The limits in `handler.py` (`MIN_SIZE`, `MAX_STEPS` and so on) are also the web form's:
`../web/test/worker-limits.test.ts` reads this file and fails when the two differ, and a pull
request that changes `handler.py` runs the web app's `check` job for that reason.

## Tests

Run them from this folder (`worker/`) with [uv](https://docs.astral.sh/uv/); no GPU is needed.
They use the versions in `pins.env`, so what is tested is what is deployed:

```sh
set -a; . ./pins.env; set +a
uv run --no-project --python "$PYTHON_VERSION" --with torch --with pillow --with "runpod==$RUNPOD_VERSION" python -m unittest test_handler
```

In PowerShell, read the pins as under Deploying and use `$PYTHON_VERSION` and `$RUNPOD_VERSION`.
On Windows and macOS this installs CPU PyTorch. On Linux it would install the much larger CUDA
build; to avoid that, do as `.github/workflows/worker.yml` does: install CPU `torch` from
`https://download.pytorch.org/whl/cpu` into a virtual environment first, then the rest from PyPI.
Passing that index to `uv run` instead fails, because uv then takes `certifi` from it too, and the
version there is too old for `runpod`.

The `Worker` workflow's `check-worker` job runs this command on every pull request that changes
this folder or the workflow, and is skipped (which counts as passed) on any other. Make
`check-worker` a required check in the `main` ruleset, for ADR 0005's reason: every commit on
`main` has then passed the Worker's tests.

They call the queue function with `.local()`, which runs its body here with a fake pipeline.
That skips Runpod's runtime, so how a Job's input becomes arguments and how an `{"error": ...}`
result fails the Job are checked only against a deployed Endpoint. For the same reason the
tests cannot send an input that isn't an object: Runpod's runtime decides what reaches the
function.

## Deploying

The Owner deploys by hand; nothing in CI does. Once per account:

1. Install the `rp` command: `uv tool install runpod==<RUNPOD_VERSION>` (or `pip install runpod==<RUNPOD_VERSION>`),
   with the version from `pins.env`, then sign in with `rp login`. In PowerShell `rp` is a built-in alias for
   `Remove-ItemProperty`, so type `runpod` instead: the same command under its other name.
2. In the Runpod console, create a secret named `hf_token` holding a Hugging Face token whose
   account has accepted the FLUX.1-dev licence. Runpod uses it to stage the weights before a
   Worker starts; our code never downloads.

Each deploy, from this folder, with that `rp`. Pin the Worker's Python and the runtime container
image to the values in `pins.env` (otherwise the Python follows the one you deploy from; the
libraries are fetched for the Worker either way), so a Worker started later runs what was tested:

```sh
set -a; . ./pins.env; set +a
rp flash deploy --python-version "$PYTHON_VERSION"
```

`rp` reads `RUNPOD_RUNTIME_TAG` from the environment, which the first line sets. In PowerShell,
read the pins first (`Get-Content pins.env | ForEach-Object { $k,$v = $_ -split '=',2; Set-Variable $k $v }`),
then `$env:RUNPOD_RUNTIME_TAG = $RUNPOD_RUNTIME_TAG` and
`runpod flash deploy --python-version $PYTHON_VERSION`. Pick a newer tag only on purpose, by editing
`pins.env`: tags are listed on Docker Hub as `runpod/queue-gpu:py<PYTHON_VERSION>-<tag>`.

The decorator has no init timeout setting, so `handler.py` sets the environment variable
`RUNPOD_INIT_TIMEOUT` to 900 s instead, as the console Endpoint had: time to load FLUX before
Runpod stops a Worker. Runpod's default is 420 s. Every deploy sends it, but an init timeout set
on the Endpoint itself wins over it, so leave that one unset. GPU types inside a pool cannot be
excluded.

Things that surprise:

- The Endpoint's settings live in `@app.queue(...)`. An edit in the console may be overwritten by
  the next deploy, so change the decorator instead.
- A deploy matches Endpoints by name. Changing `ENDPOINT_NAME`, or removing the queue function,
  makes the next deploy delete that Endpoint and create one with a new id, and the web app's
  `RUNPOD_ENDPOINT_ID` must then be changed to follow it.
- Workers receive the code through Runpod's network storage, so the Endpoint runs only in the
  data centers that have it.

## Dry run of an Endpoint deploy

The `Deploy endpoint` workflow (Actions tab, Run workflow) checks that an Endpoint deploy would
keep the Endpoint the web app uses and builds the upload, without changing anything on Runpod.
Only dry runs are supported for now: turn `dry_run` on, or the run fails at once. Give `sha`, a
full 40-character commit SHA, to check that commit; leave it empty for the current head of
`main`.

It runs in the `production` environment with the `RUNPOD_DEPLOY_API_KEY` secret and the
repository variable `RUNPOD_ENDPOINT_ID` (the live Endpoint's id), installs the `runpod` version
from `pins.env`, and runs `web/scripts/deploy-endpoint.mjs`. That script reads `APP_NAME`, the
App's flash environment (`default` unless `App(...)` names one) and `ENDPOINT_NAME` from
`handler.py`, then refuses when:

- Runpod has no Endpoint with the id `RUNPOD_ENDPOINT_ID`;
- the Endpoint with that id isn't named exactly `ENDPOINT_NAME` (flash adds nothing to the name);
- the App's flash environment holds an Endpoint the code doesn't name, which a deploy would delete;
- the Endpoint with that id isn't in the App's flash environment, so a deploy would create a
  second one.

It reads the Endpoint with Runpod's REST API (`GET /v2/serverless/<id>`) and the environment with
the GraphQL query `flashAppByName`, the same reads `rp flash deploy` makes. When every check
passes it runs `rp flash deploy --build-only --python-version <PYTHON_VERSION>` from this folder
with `RUNPOD_RUNTIME_TAG` set, which builds the upload and calls no Runpod API, and writes a
summary naming the commit, the Endpoint, the runtime tag and the `runpod` version. The key reaches
`rp` only through its environment, and any copy of it in `rp`'s output is replaced with `***`.

If the first dry run fails on permissions, widen the scopes of `RUNPOD_DEPLOY_API_KEY` in the
Runpod console (Deploy web uses the same key).

## Why a Job failed

The Job's status (the console's Requests tab, or `/status/<job id>`) has the reason in `error`.
The Endpoint's Logs tab has it too:

- A refused Job (bad input) logs `Job refused: <reason>` at level `WARN`, written by `handler.py`
  with Runpod's own logger (`runpod.RunPodLogger`), so it follows `RUNPOD_LOG_LEVEL` like Runpod's
  lines. The Job id isn't passed to the queue function, so the line's `requestId` is empty; a
  Worker runs one Job at a time, so Runpod's `Started.` line just before it carries the id.
- An exception while generating is logged by Runpod as `Captured Handler Exception`, with the
  Job id, the message and the traceback; the Job's `error` holds the same as JSON.
- FLUX failing to load at Worker start prints a traceback, and the Worker stops before taking a
  Job; Runpod starts another.

`handler.py` never logs a prompt.
