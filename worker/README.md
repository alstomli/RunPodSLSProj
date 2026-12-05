# Worker

The Worker: our code that Runpod runs to process Jobs for the Endpoint, generating Images with
FLUX.1-dev (terms in `../GLOSSARY.md`). It is declared with the `runpod` package's `App` and
`@app.queue`, and its Endpoint is deployed with `rp flash deploy` on Runpod's runtime container
image; ADR 0009 says why.

## Layout

- `handler.py` the Worker's code: the App, the queue function `generate_image` (Endpoint
  `ENDPOINT_NAME`, `flux_dev_worker_v2`) with the Endpoint's settings, the init hook that loads
  FLUX once per Worker, and the checks on a Job's settings
- `requirements.txt` the Python libraries uploaded with the code; PyTorch comes from Runpod's
  container image and is left out of the upload. `runpod` must not be listed: a deploy copies in
  the `runpod` package of the `rp` command that runs it, so the Worker gets the version in
  `pins.env`, which both ways of deploying install
- `.runpodignore` an allow-list, so a deploy uploads only `handler.py`, `requirements.txt` and
  the `adapters/` folder
- `adapters/` the paper-cut adapter's file, when it is in place; git ignores this folder (see
  [The paper-cut adapter](#the-paper-cut-adapter))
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

In PowerShell, read the pins as under Deploying by hand and use `$PYTHON_VERSION` and `$RUNPOD_VERSION`.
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

## The paper-cut adapter

The Worker can attach a LoRA adapter, trained by the Owner on FLUX.1-dev, that draws flat red
traditional Chinese paper-cuts (jianzhi). The environment variable `IMAGE_ADAPTER`, declared with
the Endpoint's other variables in `@app.queue(...)` from the `IMAGE_ADAPTER` line near the top of
`handler.py`, switches it:

- `true`: at Worker start, after FLUX.1-dev loads, the Worker checks the file's SHA-256 and
  attaches the adapter with diffusers' `load_lora_weights` at strength 1.0. It is not fused into
  FLUX.1-dev's weights. It then applies to every Job on that Worker.
- `false`, unset or any other value: nothing is attached and the file is not needed; the Worker
  behaves as it did before the adapter existed.

Either way the Worker logs one line at start, `Paper-cut adapter loaded: <file>` or
`Paper-cut adapter not loaded: IMAGE_ADAPTER is not true`. To switch, edit the `IMAGE_ADAPTER`
line and deploy; a change in the console is overwritten by the next deploy.

The file is the checkpoint from training step 1,750, `ADAPTER_FILE` in `handler.py`
(`jianzhi_flux_v1_000001750.safetensors`, 171,969,360 bytes), with its SHA-256 pinned as
`ADAPTER_SHA256`. It was trained with ostris ai-toolkit and needs `peft`, which is in
`requirements.txt`. It is not in git, because the repository is public and the adapter was trained
on unlicensed scans: the Owner keeps it, and a copy is on the training network volume. A deploy
with the adapter on must have it at `worker/adapters/<ADAPTER_FILE>`, where git ignores it and the
allow-list uploads it with the code; Workers never download it. If it is missing, or its SHA-256
is not the pinned one, the Worker stops at start before taking a Job, with a message naming the
file and what to check, and Runpod starts another, which fails the same way. Fix the file and
deploy again, or deploy with `IMAGE_ADAPTER` set to `false`.

### The "jianzhi style" rewrite

The adapter only gives a flat red paper-cut when the prompt reads in the form it was tested with,
so while it is loaded (the Worker attached it at start; `adapter_loaded` in `handler.py`) the
Worker rewrites a prompt that contains the phrase "jianzhi style", in any letter case and anywhere
in the prompt, before the pipeline sees it:

```
a cat on a sofa, jianzhi style
-> jianzhi style, red Chinese paper-cut of a cat on a sofa, plain white background
```

- Every occurrence of the phrase (spaces between its words may be any whitespace, and it must be
  whole words) is removed, together with a leading "in", "in a", "in an" or "in the" ("a cat in
  jianzhi style"). The rest is then tidied: runs of spaces become one, a doubled comma where the
  phrase sat becomes one ("a cat, jianzhi style, on a sofa" gives "a cat, on a sofa"), and
  spaces, commas, semicolons, colons and a lone full stop left at either end are dropped. The
  User's own "?", "!", ellipsis or anything else there stays ("what is this?, jianzhi style"
  keeps its "?").
- If nothing is left, because the prompt was only the phrase, the pipeline gets `jianzhi style,
  red Chinese paper-cut, plain white background`.
- Other prompts, including ones with "paper-cut", "papercut" or "剪纸", go through exactly as the
  User wrote them (trimmed). So does every prompt when the adapter is not loaded.
- Only the pipeline gets the rewritten prompt. The Job's result, and so the stored Image, returns
  the User's own trimmed prompt, and the Worker never logs a prompt, either one.

## Deploying the Endpoint

The Owner deploys the Endpoint by starting the `Deploy endpoint` workflow. The manual
`rp flash deploy` below is a fallback for when GitHub Actions is unavailable.

Once per account, in the Runpod console, create a secret named `hf_token` holding a Hugging Face
token whose account has accepted the FLUX.1-dev licence. Runpod uses it to stage the weights
before a Worker starts; our code never downloads.

Every deploy pins the Worker's Python and the runtime container image to the values in
`pins.env` (otherwise the Python would follow the one deploying; the libraries are fetched for
the Worker either way), so a Worker started later runs what was tested. Pick a newer tag only on
purpose, by editing `pins.env`: tags are listed on Docker Hub as
`runpod/queue-gpu:py<PYTHON_VERSION>-<tag>`.

### The Deploy endpoint workflow

Actions tab, `Deploy endpoint`, Run workflow. Its inputs:

- `sha`: a full 40-character commit SHA to deploy, for a rollback or a chosen commit; leave it
  empty for the current head of `main`. The run refuses a commit that isn't on `main`; every
  commit on `main` has passed `check-worker`. A commit from before this workflow has no
  `pins.env`, and the run refuses it: deploy such a commit by hand, as
  [Deploying by hand](#deploying-by-hand-fallback) says.
- `dry_run` (default off): do every check and build the upload with
  `rp flash deploy --build-only`, which calls no Runpod API, so nothing on Runpod changes. Turn it
  on to see that a deploy would succeed before making it.
- `allow_new_endpoint` (default off): deploy even when the checks below say the Endpoint's id
  would change, for a deliberate rename. The run summary then names the new Endpoint id: change
  the web pod's `RUNPOD_ENDPOINT_ID` and the repository variable `RUNPOD_ENDPOINT_ID` to it, or
  the web app keeps sending Jobs to the deleted Endpoint.

One-time setup:

- The repository variable `RUNPOD_ENDPOINT_ID` holds the live Endpoint's id. The run fails at
  once without it.
- The `production` environment's `RUNPOD_DEPLOY_API_KEY` secret, which Deploy web uses too,
  needs scopes that cover flash deploys: the GraphQL flash operations, templates, Endpoints and
  the upload URL. If a dry run or deploy fails on permissions, widen the key's scopes in the
  Runpod console.
- The paper-cut adapter's file (see [The paper-cut adapter](#the-paper-cut-adapter)), which git
  doesn't hold, so the run fetches it from a private Hugging Face model repository:
  1. On Hugging Face, create a model repository and make it private. Upload the file to its
     `main` branch at the top level, under its exact `ADAPTER_FILE` name, with the web page's
     "Upload files" or `hf upload <owner>/<name> <path to the file> <ADAPTER_FILE>`.
  2. Create a fine-grained Hugging Face access token with only "Read access to contents" of that
     one repository. It needs nothing else.
  3. Set the repository variable `HF_JIANZHI_ADAPTOR_ID` to the repository's id, `<owner>/<name>`,
     and the `production` environment's secret `HF_JIANZHI_LORA_TOKEN` to the token.

  A run whose code declares `IMAGE_ADAPTER` other than `true`, or doesn't declare it (a commit
  from before the adapter, such as an older one for a rollback), needs neither and fetches
  nothing.

The run uses the `production` environment and runs one at a time (a second waits). It takes only
the `worker/` folder from the chosen commit; the deploy script and its checks come from the ref
the workflow was started from, so a chosen commit can't change them. It installs the `runpod`
version from the chosen commit's `pins.env`, and runs `web/scripts/deploy-endpoint.mjs` with
`WORKER_FOLDER` pointing at that commit's `worker/` (without it, the script deploys this folder).
That script reads
`APP_NAME`, the App's flash environment (`default` unless `App(...)` names one),
`ENDPOINT_NAME` and the adapter's lines (`IMAGE_ADAPTER`, `ADAPTER_FILE`, `ADAPTER_SHA256`) from
`handler.py`.

When `IMAGE_ADAPTER` is `true`, it first puts the adapter file at `adapters/<ADAPTER_FILE>` in
the Worker folder being deployed, so the upload carries it. A file already there with the pinned
SHA-256 is used as it is. Otherwise it downloads
`https://huggingface.co/<HF_JIANZHI_ADAPTOR_ID>/resolve/main/<ADAPTER_FILE>` with the token, straight
to disk (up to 15 minutes), and checks its SHA-256 against `ADAPTER_SHA256`. If the variable or
the token is missing, the download fails, or the SHA-256 differs, the run stops with one line
saying what went wrong, before anything is asked of Runpod and before `rp` runs, on a dry run as
on a real deploy. The token is sent only to `huggingface.co`, not to the file host it redirects
to; it is kept out of `rp`'s environment and replaced with `***` if it ever appears in the output.

Then, unless `allow_new_endpoint` is on, it refuses before deploying when:

- Runpod has no Endpoint with the id `RUNPOD_ENDPOINT_ID`;
- the Endpoint with that id isn't named exactly `ENDPOINT_NAME` (flash adds nothing to the name);
- the App's flash environment holds an Endpoint the code doesn't name, which a deploy would delete;
- the Endpoint with that id isn't in the App's flash environment, so a deploy would create a
  second one.

It reads the Endpoint with Runpod's REST API (`GET /v2/serverless/<id>`) and the environment with
the GraphQL query `flashAppByName`, the same reads `rp flash deploy` makes. The environment comes
from GraphQL because Runpod's REST API can't show flash environments. It then runs
`rp flash deploy --python-version <PYTHON_VERSION>` (with `--build-only` on a dry run) from this
folder with `RUNPOD_RUNTIME_TAG` set. After a real deploy it lists the Endpoints again
(`GET /v2/serverless`) and fails unless the one named `ENDPOINT_NAME` still has the id
`RUNPOD_ENDPOINT_ID`; it never reads the id from `rp`'s printed table. The summary names the
commit, the Endpoint and its id, the runtime tag, the `runpod` version, whether the paper-cut
adapter was included (and whether it was fetched, replacing a file with the wrong SHA-256 if one
was there, or already in place), whether the deploy was
real, and anything `allow_new_endpoint` let through. A failure ends with one line saying what
went wrong. The key reaches `rp` only through its environment, and any copy of it in `rp`'s
output is replaced with `***`. Tests send the script's own Runpod reads to a fake with
`DEPLOY_ENDPOINT_RUNPOD_URL`, and its download to a fake Hugging Face with
`DEPLOY_ENDPOINT_HUGGING_FACE_URL`; the script keeps both out of `rp`'s environment.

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

If `handler.py` declares `IMAGE_ADAPTER = "true"`, put the adapter file at
`adapters/<ADAPTER_FILE>` in this folder first: copy the Owner's copy there, or one downloaded
from the private Hugging Face repository (download it elsewhere and copy only the file, since
everything in `adapters/` is uploaded). Check its SHA-256
(`sha256sum`, or `Get-FileHash` in PowerShell) is `ADAPTER_SHA256`; a Worker refuses to start
with any other. A deploy by hand needs neither the repository variable nor the token.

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

### Notes on every deploy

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
  `RUNPOD_ENDPOINT_ID` must then be changed to follow it. The Deploy endpoint workflow refuses
  such a deploy unless `allow_new_endpoint` is on.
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
  Job; Runpod starts another. A missing or wrong paper-cut adapter file does the same, with a
  message naming the file.

`handler.py` never logs a prompt.
