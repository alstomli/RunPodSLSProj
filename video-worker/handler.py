"""The Video Worker: makes Videos with Wan2.2-TI2V-5B for the Video Endpoint. See README.md."""

import base64
import http.client
import io
import json
import math
import os
import secrets
import tempfile
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

import runpod

MODEL_ID = "Wan-AI/Wan2.2-TI2V-5B-Diffusers"
APP_NAME = "wan-video-worker"
ENDPOINT_NAME = "wan22_ti2v_video_worker"
CACHE_ROOT = Path("/runpod-volume/huggingface-cache/hub")

FRAMES = 121
FPS = 24
STEPS = 50
GUIDANCE = 5.0
MAX_SEED = 2**32 - 1
NEGATIVE_PROMPT = (
    "Bright tones, overexposed, static, blurred details, subtitles, style, works, paintings, "
    "images, static, overall gray, worst quality, low quality, JPEG compression residue, ugly, "
    "incomplete, extra fingers, poorly drawn hands, poorly drawn faces, deformed, disfigured, "
    "misshapen limbs, fused fingers, still picture, messy background, three legs, many people "
    "in the background, walking backwards"
)
UPLOAD_TIMEOUT_SECONDS = 300
MAX_ASPECT = 8
FIELDS = {"image_base64", "prompt", "seed", "upload_url"}
MAX_BIT_RATE = 15_000_000
MAX_AREA = 1280 * 704
VAE_SPATIAL_COMPRESSION = 16
TRANSFORMER_PATCH_SIDE = 2
SIZE_STEP = VAE_SPATIAL_COMPRESSION * TRANSFORMER_PATCH_SIDE

log = runpod.RunPodLogger()

pipe = None


def resolve_snapshot(model_id=MODEL_ID, cache_root=CACHE_ROOT):
    """Find the cached model folder, or raise RuntimeError."""
    model_dir = Path(cache_root) / f"models--{model_id.replace('/', '--')}"
    ref = model_dir / "refs" / "main"
    if ref.is_file():
        snapshot = model_dir / "snapshots" / ref.read_text().strip()
        if (snapshot / "model_index.json").is_file():
            return snapshot
    for snapshot in sorted(model_dir.glob("snapshots/*")):
        if (snapshot / "model_index.json").is_file():
            return snapshot
    raise RuntimeError(
        f"{model_id} is not in {cache_root}. Check the queue function's model= "
        "and that the Runpod secret hf_token holds a Hugging Face token with access."
    )


def load_pipeline():
    snapshot = resolve_snapshot()

    import torch
    from diffusers import AutoencoderKLWan, WanImageToVideoPipeline

    print(f"Loading {MODEL_ID} from {snapshot}")
    vae = AutoencoderKLWan.from_pretrained(
        snapshot, subfolder="vae", torch_dtype=torch.float32, local_files_only=True
    )
    loaded = WanImageToVideoPipeline.from_pretrained(
        snapshot, vae=vae, torch_dtype=torch.bfloat16, local_files_only=True
    ).to("cuda")
    print(f"Model loaded: {torch.cuda.memory_allocated() / 1e9:.1f} GB on GPU")
    return loaded


def video_size(width, height):
    """Return the Video's (width, height): the Source Image's shape at about MAX_AREA pixels.

    The same rule as Diffusers' Wan image-to-video example.
    """
    aspect = height / width
    return (
        round(math.sqrt(MAX_AREA / aspect)) // SIZE_STEP * SIZE_STEP,
        round(math.sqrt(MAX_AREA * aspect)) // SIZE_STEP * SIZE_STEP,
    )


def encode_mp4(frames, fps):
    import av
    import numpy as np

    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "video.mp4")
        with av.open(path, mode="w", format="mp4", options={"movflags": "+faststart"}) as container:
            stream = container.add_stream("libx264", rate=fps)
            stream.height, stream.width = frames.shape[1:3]
            stream.pix_fmt = "yuv420p"
            stream.options = {
                "crf": "18",
                "preset": "medium",
                "maxrate": str(MAX_BIT_RATE),
                "bufsize": str(MAX_BIT_RATE // 2),
            }
            for frame in frames:
                pixels = (np.clip(frame, 0, 1) * 255).round().astype(np.uint8)
                for packet in stream.encode(av.VideoFrame.from_ndarray(pixels, format="rgb24")):
                    container.mux(packet)
            for packet in stream.encode():
                container.mux(packet)
        with open(path, "rb") as file:
            return file.read()


def reset_gpu_memory_peak():
    import torch

    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()


def gpu_memory_peak():
    import torch

    if not torch.cuda.is_available():
        return "no GPU"
    return f"{torch.cuda.max_memory_allocated() / 1e9:.1f} GB"


class JobFailed(Exception):
    """A Job that can't finish, with a message for its result."""


def upload(url, video):
    """PUT the Video to the signed upload URL, or raise JobFailed.

    Messages never hold the URL: its token would let anyone upload in the Video's place.
    """
    request = urllib.request.Request(
        url, data=video, method="PUT", headers={"Content-Type": "video/mp4"}
    )
    try:
        with urllib.request.urlopen(request, timeout=UPLOAD_TIMEOUT_SECONDS):
            pass
    except urllib.error.HTTPError as error:
        message = f"Uploading the Video was refused: HTTP {error.code}"
        reason = storage_message(error)
        raise JobFailed(f"{message}: {reason}" if reason else message) from None
    except urllib.error.URLError as error:
        raise JobFailed(f"Uploading the Video failed: {error.reason}") from None
    except (OSError, http.client.HTTPException) as error:
        raise JobFailed(f"Uploading the Video failed: {error!r}") from None


def storage_message(error):
    """Supabase Storage's own reason for a refusal, such as the file being too large, if any."""
    try:
        message = json.loads(error.read(4096)).get("message")
    except Exception:
        return None
    return message[:200] if isinstance(message, str) and message else None


def source_image(value):
    """Return the Source Image as RGB, or raise ValueError."""
    from PIL import Image

    if not isinstance(value, str):
        raise ValueError("image_base64 must be a string")
    try:
        image = Image.open(io.BytesIO(base64.b64decode(value, validate=True)))
        if image.format != "PNG":
            raise ValueError
        image = image.convert("RGB")
    except Exception:
        raise ValueError("image_base64 must be a PNG, base64-encoded") from None
    if max(image.size) > MAX_ASPECT * min(image.size):
        raise ValueError(
            f"image_base64 must be at most {MAX_ASPECT} times as wide as tall, or as tall as wide"
        )
    return image


def validate(job_input):
    """Return complete settings, or raise ValueError describing the problem."""
    unknown = sorted(set(job_input) - FIELDS)
    if unknown:
        raise ValueError(f"unknown input fields: {', '.join(unknown)}")

    prompt = job_input.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("prompt must be a non-empty string")

    seed = job_input.get("seed", secrets.randbelow(MAX_SEED + 1))
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise ValueError("seed must be an integer")
    if not 0 <= seed <= MAX_SEED:
        raise ValueError(f"seed must be between 0 and {MAX_SEED}")

    image = source_image(job_input.get("image_base64"))

    upload_url = job_input.get("upload_url")
    if not isinstance(upload_url, str):
        raise ValueError("upload_url must be a string")
    parts = urllib.parse.urlsplit(upload_url)
    if parts.scheme != "https" or not parts.hostname:
        raise ValueError("upload_url must be an https URL")

    return {"prompt": prompt.strip(), "seed": seed, "image": image, "upload_url": upload_url}


app = runpod.App(APP_NAME)


def make_video(settings, width, height):
    """Return the Video as MP4 bytes, or raise JobFailed."""
    import torch
    from PIL import Image

    try:
        output = pipe(
            image=settings["image"].resize((width, height), Image.Resampling.LANCZOS),
            prompt=settings["prompt"],
            negative_prompt=NEGATIVE_PROMPT,
            height=height,
            width=width,
            num_frames=FRAMES,
            num_inference_steps=STEPS,
            guidance_scale=GUIDANCE,
            generator=torch.Generator("cpu").manual_seed(settings["seed"]),
            output_type="np",
        )
        return encode_mp4(output.frames[0], FPS)
    except Exception as error:
        traceback.print_exc()
        raise JobFailed(f"Making the Video failed: {error}") from None


@app.queue(
    name=ENDPOINT_NAME,
    gpu=[
        runpod.GpuGroup.AMPERE_48,
        runpod.GpuGroup.ADA_48_PRO,
        runpod.GpuGroup.AMPERE_80,
        runpod.GpuGroup.BLACKWELL_96,
        runpod.GpuGroup.ADA_80_PRO,
    ],
    workers=(0, 1),
    idle_timeout=60,
    execution_timeout_ms=900_000,
    container_disk_gb=20,
    flashboot=True,
    min_cuda_version="12.8",
    model=runpod.Model(MODEL_ID),
    env={
        "HF_TOKEN": runpod.Secret("hf_token"),
        "RUNPOD_INIT_TIMEOUT": "900",
    },
)
def generate_video(**job_input):
    try:
        settings = validate(job_input)
    except ValueError as error:
        log.warn(f"Job refused: {error}")
        return {"error": str(error)}
    width, height = video_size(*settings["image"].size)
    try:
        reset_gpu_memory_peak()
        started = time.monotonic()
        video = make_video(settings, width, height)
        seconds = time.monotonic() - started
        upload(settings["upload_url"], video)
    except JobFailed as error:
        log.error(f"Job failed: {error}")
        return {"error": str(error)}
    log.info(f"Video made in {seconds:.1f} s, GPU memory peak {gpu_memory_peak()}")
    return {
        "width": width, "height": height, "frames": FRAMES, "fps": FPS,
        "seed": settings["seed"], "prompt": settings["prompt"], "size_bytes": len(video),
    }


@generate_video.init
def start_worker():
    global pipe
    pipe = load_pipeline()
