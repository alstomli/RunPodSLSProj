# Video Worker

The Video Endpoint's Worker (terms in `../GLOSSARY.md`). ADR 0011 says why it is its own flash
App, and ADR 0012 how it uploads the MP4. `requirements.txt` and `pins.env` follow the same rules
as `../worker/`'s (`../worker/README.md`); the tests take PyAV's version from `requirements.txt`,
so the encoder they check is the one deployed.

## Where the settings come from

The constants in `handler.py` follow these sources:

- The output size keeps the Source Image's aspect ratio at about the pixel area of 1280×704,
  both sides rounded down to multiples of 32 (the VAE's 16× spatial compression times the
  transformer's 2×2 patches): the rule in Diffusers' Wan image-to-video example.
- 121 frames at 24 fps, 50 steps, guidance 5.0 and the VAE in float32 are the model card's
  settings; the negative prompt is Diffusers' Wan image-to-video example's.
- The model's repository names the text-to-video `WanPipeline`; `WanImageToVideoPipeline` loads the
  same weights and, with the `expand_timesteps` its `model_index.json` sets, takes the Source Image
  as the first frame.
- `+faststart` puts the index first, so browsers can play while loading. x264's rate buffer holds
  only half a second: a small buffer keeps the burst it allows at the start from pushing a short
  Video over the size ADR 0012 counts on.

## Tests

Run them from this folder (`video-worker/`) with [uv](https://docs.astral.sh/uv/); no GPU is
needed. They use the versions in `pins.env`:

```sh
set -a; . ./pins.env; set +a
uv run --no-project --python "$PYTHON_VERSION" --with torch --with pillow --with numpy --with cryptography --with "runpod==$RUNPOD_VERSION" --with "$(grep '^av==' requirements.txt)" python -m unittest test_handler
```

In PowerShell, read the pins as `../worker/README.md` shows, and use `$PYTHON_VERSION`,
`$RUNPOD_VERSION` and `(Select-String '^av==' requirements.txt).Line`. On Linux, install CPU
`torch` first, as `../worker/README.md` says.

They take about two minutes, most of it encoding the MP4 for real.

## Deploying the Video Endpoint

Once per account, in the Runpod console, create a secret named `hf_token` holding a Hugging Face
token (the Image Endpoint's is the same secret).

Install `rp` as [`../worker/README.md`](../worker/README.md#deploying-by-hand-fallback) says.
Before deploying, from this folder, check that `rp flash env get default` lists nothing but this
App's Endpoint (none on the first deploy): any other Endpoint there would be deleted. Then deploy
with the pins, with the same commands as the Image Endpoint's deploy by hand, from this folder.

Afterwards `rp endpoint list --name wan22_ti2v_video_worker` shows the Endpoint and its id. Set
the web pod's `RUNPOD_VIDEO_ENDPOINT_ID` to that id and `RUNPOD_VIDEO_API_KEY` to a key that can
run it; the Video features stay hidden until the id is set.

Leave the Endpoint's own init timeout unset in the console: it wins over the one the decorator
sends (ADR 0009).

## Why a Job failed

The Job's status (the console's Requests tab, or `/status/<job id>`) has the reason in `error`.
The Endpoint's Logs tab has it too. Runpod itself logs a returned error only at debug level, which
is why `handler.py` logs refusals and failures itself.

A finished Job logs its GPU memory peak. A peak well above the model's own size (the
`Model loaded: … GB on GPU` line at Worker start) shows the Video was made on the GPU. The
console's GPU panel reads 0 on a MIG slice, so don't go by it.
