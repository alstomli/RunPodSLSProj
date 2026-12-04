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
- `test_handler.py` the handler's tests

The limits in `handler.py` (`MIN_SIZE`, `MAX_STEPS` and so on) are also the web form's:
`../web/test/worker-limits.test.ts` reads this file and fails when the two differ, and a pull
request that changes `handler.py` runs the web app's `check` job for that reason.

## Tests

Run them from this folder (`worker/`) with [uv](https://docs.astral.sh/uv/); no GPU is needed:

```sh
uv run --no-project --python 3.13 --with torch --with pillow --with runpod==2.4.1 python -m unittest test_handler
```

Any Python from 3.10 to 3.14 works. On Windows and macOS this installs CPU PyTorch; on Linux add
`--index https://download.pytorch.org/whl/cpu` to avoid the much larger CUDA build.

They call the queue function with `.local()`, which runs its body here with a fake pipeline.
That skips Runpod's runtime, so how a Job's input becomes arguments and how an `{"error": ...}`
result fails the Job are checked only against a deployed Endpoint. For the same reason the
tests cannot send an input that isn't an object: Runpod's runtime decides what reaches the
function.

## Deploying

The Owner deploys by hand; nothing in CI does. Once per account:

1. Install the `rp` command: `uv tool install runpod==2.4.1` (or `pip install runpod==2.4.1`),
   then sign in with `rp login`. In PowerShell `rp` is a built-in alias for
   `Remove-ItemProperty`, so type `runpod` instead: the same command under its other name.
2. In the Runpod console, create a secret named `hf_token` holding a Hugging Face token whose
   account has accepted the FLUX.1-dev licence. Runpod uses it to stage the weights before a
   Worker starts; our code never downloads.

Each deploy, from this folder, with that `rp`. Pin the Worker's Python to 3.12
(otherwise it follows the Python you deploy from; the libraries are fetched for the Worker either
way) and pin the runtime container image, so a Worker started later runs what was tested:

```sh
RUNPOD_RUNTIME_TAG=runpod-sdk-runtime-v0.2.2 rp flash deploy --python-version 3.12
```

In PowerShell, set the tag first: `$env:RUNPOD_RUNTIME_TAG = "runpod-sdk-runtime-v0.2.2"`, then
`runpod flash deploy --python-version 3.12`. Pick a newer tag only on purpose: they are listed on
Docker Hub as `runpod/queue-gpu:py3.12-<tag>`.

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
