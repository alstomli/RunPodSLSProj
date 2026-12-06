# Video Worker

The Video Worker: our code that Runpod runs to process Jobs for the Video Endpoint, making a
Video from a Source Image and a prompt with Wan2.2-TI2V-5B (terms in `../GLOSSARY.md`). It is
its own flash App, separate from the Image Endpoint's in `../worker/`, and the Owner deploys it
by hand (ADR 0011). Everything ADR 0009 says about the Worker applies here too: it runs on
Runpod's `runpod/queue-gpu` runtime image, pinned by tag, and its settings live in the
decorator. It uploads the MP4 itself through a one-time signed upload URL (ADR 0012).

## Layout

- `handler.py` the Video Worker's code: the App `wan-video-worker`, the queue function
  `generate_video` (Endpoint `ENDPOINT_NAME`, `wan22_ti2v_video_worker`) with the Endpoint's
  settings, the init hook that loads the model once per Worker, the checks on a Job's input,
  the MP4 encoding and the upload
- `requirements.txt` the Python libraries uploaded with the code; PyTorch comes from Runpod's
  runtime image and is left out. `runpod` must not be listed: a deploy copies in the `runpod`
  package of the `rp` command that runs it, so the Worker gets the version in `pins.env`
- `.runpodignore` an allow-list, so a deploy uploads only `handler.py` and `requirements.txt`
- `pins.env` the pinned versions as `KEY=value` lines: `RUNPOD_VERSION`, `RUNPOD_RUNTIME_TAG` and
  `PYTHON_VERSION` (the Worker's). The tests, CI and the deploy below read them from here, so
  change a pin only in this file. The tests take PyAV's version from `requirements.txt`, so the
  encoder they check is the one deployed
- `test_handler.py` the tests

## A Job

Input, all fields required except `seed`; any other field is refused:

- `image_base64`: the Source Image, a PNG, base64-encoded. One side may be at most 8 times the
  other (`MAX_ASPECT`).
- `prompt`: a non-empty string once trimmed, describing the motion.
- `seed`: an integer from 0 to 2^32 − 1; random if missing.
- `upload_url`: an `https` URL the Video is PUT to, a Supabase Storage signed upload URL for
  exactly `videos/<user id>/<video id>.mp4`.

A refused Job returns `{"error": ...}` naming the field, before anything reaches the model.

The Video keeps the Source Image's aspect ratio at about the pixel area of 1280×704, with both
sides rounded down to multiples of 32 (the VAE's 16× spatial compression times the
transformer's 2×2 patches), the rule in Diffusers' Wan image-to-video example: 1280×704 and
704×1280 stay as they are, a square becomes 928×928, 16:9 becomes 1248×704. The Source Image is
resized to that size and becomes the first frame. Every Video is 121 frames at 24 fps (about
5 s), made with 50 steps and guidance 5.0, the model card's settings, and the negative prompt
of Diffusers' Wan image-to-video example. The model's repository names the text-to-video
`WanPipeline`; `WanImageToVideoPipeline` loads the same weights and, with the `expand_timesteps`
its `model_index.json` sets, takes the Source Image as the first frame. The VAE runs in float32,
as the model card's example does. `MAX_ASPECT` is 8, where Image Jobs allow up to 6.

The frames are encoded as MP4 with PyAV: H.264 (`libx264`), `yuv420p`, `+faststart` (the index
first, so browsers can play while loading), constant quality (CRF 18) held to at most about
15 Mbps by x264's rate buffer, so a Video is at most about 10 MB, well under the `videos`
bucket's 50 MB limit (ADR 0012). The rate buffer holds half a second at that rate: a small
buffer keeps the burst it allows at the start from pushing a short Video over. The MP4 is PUT
to `upload_url` with `Content-Type: video/mp4`, with `UPLOAD_TIMEOUT_SECONDS` to send it.

On success the Job returns `{width, height, frames, fps, seed, prompt, size_bytes}` (the prompt
trimmed) and no file bytes. If making the Video fails, or the upload is refused (Storage's own
reason, such as the 50 MB limit, is passed on) or can't be sent, it returns `{"error": ...}` with
a message saying which. Messages and logs never hold the upload URL, whose token would let
anyone upload in the Video's place.

## Tests

Run them from this folder (`video-worker/`) with [uv](https://docs.astral.sh/uv/); no GPU is
needed. They use the versions in `pins.env`:

```sh
set -a; . ./pins.env; set +a
uv run --no-project --python "$PYTHON_VERSION" --with torch --with pillow --with numpy --with cryptography --with "runpod==$RUNPOD_VERSION" --with "$(grep '^av==' requirements.txt)" python -m unittest test_handler
```

In PowerShell, read the pins as under Deploying, and use `$PYTHON_VERSION`, `$RUNPOD_VERSION`
and `(Select-String '^av==' requirements.txt).Line`. On Linux, install CPU `torch` from
`https://download.pytorch.org/whl/cpu` into a virtual environment first, as
`.github/workflows/video-worker.yml` does (`../worker/README.md` says why).

They call the queue function with `.local()`, with a fake pipeline that returns frames and a
local HTTPS server, with a self-signed certificate the tests trust through `SSL_CERT_FILE`,
standing in for the upload URL. The MP4 is really encoded and read back. They take about two
minutes, most of it encoding. As for the Image Worker, `.local()` skips Runpod's runtime, so how
a Job's input becomes arguments and how an `{"error": ...}` result fails the Job are checked only
against a deployed Endpoint, and the real model is never loaded.

The `Video Worker` workflow's `check-video-worker` job runs them on every pull request that
changes this folder or the workflow, and is skipped (which counts as passed) on any other. Make
`check-video-worker` a required check in the `main` ruleset (ADR 0005).

## Deploying the Video Endpoint

The Owner deploys it by hand; no workflow does (ADR 0011).

Once per account, in the Runpod console, create a secret named `hf_token` holding a Hugging Face
token (the Image Endpoint's is the same secret). Runpod uses it to stage the Wan2.2-TI2V-5B
weights named by `model=` in its model cache before a Worker starts; Workers load them offline
and never download (`handler.py` sets `HF_HUB_OFFLINE` and `TRANSFORMERS_OFFLINE` before any
Hugging Face library is imported).

Install the `rp` command at the version in `pins.env`: `uv tool install runpod==<RUNPOD_VERSION>`
(or `pip install runpod==<RUNPOD_VERSION>`), then sign in with `rp login`. In PowerShell `rp` is
a built-in alias for `Remove-ItemProperty`, so type `runpod` instead.

Before deploying, from this folder, check that `rp flash env get default` lists nothing but this
App's Endpoint (none on the first deploy): any other Endpoint there would be deleted. The Image
Endpoint is in its own App, `flux-image-worker`, so this deploy can't touch it.

Then deploy with the pins:

```sh
set -a; . ./pins.env; set +a
rp flash deploy --python-version "$PYTHON_VERSION"
```

`rp` reads `RUNPOD_RUNTIME_TAG` from the environment, which the first line sets. In PowerShell,
read the pins first (`Get-Content pins.env | ForEach-Object { $k,$v = $_ -split '=',2; Set-Variable $k $v }`),
then `$env:RUNPOD_RUNTIME_TAG = $RUNPOD_RUNTIME_TAG` and
`runpod flash deploy --python-version $PYTHON_VERSION`.

Afterwards `rp endpoint list --name wan22_ti2v_video_worker` shows the Endpoint and its id. Set
the web pod's `RUNPOD_VIDEO_ENDPOINT_ID` to that id and `RUNPOD_VIDEO_API_KEY` to a key that can
run it; the Video features stay hidden until the id is set.

Things that surprise, as for the Image Endpoint:

- The Endpoint's settings live in `@app.queue(...)`: the 48, 80 and 96 GB GPU pools the Image
  Endpoint uses (Wan2.2-TI2V-5B with its text encoder fits in 48 GB), at most one Worker and none when idle (`workers=(0, 1)`, `idle_timeout=60`), a
  10-minute execution timeout after which Runpod fails the Job, and `RUNPOD_INIT_TIMEOUT` of
  900 s to load the model (the decorator has no init timeout setting; leave the Endpoint's own
  unset, or it wins). A change in the console may be overwritten by the next deploy.
- Changing `ENDPOINT_NAME`, or removing or renaming the queue function, makes the next deploy
  delete the Endpoint and create one with a new id, which `RUNPOD_VIDEO_ENDPOINT_ID` must then
  follow.
- Pick a newer runtime tag only on purpose, by editing `pins.env`: tags are listed on Docker Hub
  as `runpod/queue-gpu:py<PYTHON_VERSION>-<tag>`.

## Why a Job failed

The Job's status (the console's Requests tab, or `/status/<job id>`) has the reason in `error`.
The Endpoint's Logs tab has it too:

- A refused Job logs `Job refused: <reason>` at level `WARN` (Runpod itself logs a returned
  error only at debug level). `handler.py` logs through Runpod's own `RunPodLogger`, which on an
  Endpoint writes the same levelled JSON lines as the runtime.
- A Job whose Video couldn't be made or uploaded logs `Job failed: <reason>` at level `ERROR`.
  When making it failed, the traceback follows on the Worker's standard error.
- A finished Job logs `Video made in <seconds> s, GPU memory peak <GB>` at level `INFO`. A peak
  well above the model's own size (the `Model loaded: … GB on GPU` line at Worker start) shows the
  Video was made on the GPU. The console's GPU panel reads 0 on a MIG slice, so don't go by it.
- A Job still running after 15 minutes is stopped by Runpod.
- The model failing to load at Worker start prints a traceback, and the Worker stops before
  taking a Job; Runpod starts another. A missing model names `model=` and the `hf_token` secret.

`handler.py` never logs a prompt or the upload URL.
