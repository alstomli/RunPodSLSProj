"""The Video Worker: makes Videos with Wan2.2-TI2V-5B for the Video Endpoint. See README.md."""

import base64
import io
import math
import os
import secrets
import tempfile
import urllib.request

# Must be set before any Hugging Face library is imported.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

import runpod

APP_NAME = "wan-video-worker"
ENDPOINT_NAME = "wan22_ti2v_video_worker"

FRAMES = 121
FPS = 24
STEPS = 50
GUIDANCE = 5.0
MAX_SEED = 2**32 - 1
# About 10 MB for 121 frames at 24 fps, well under the videos bucket's 50 MB limit (ADR 0012).
MAX_BIT_RATE = 15_000_000

# The Video's pixel area, and the step both sides are rounded down to: the VAE's 16x spatial
# compression times the transformer's 2x2 patches.
MAX_AREA = 1280 * 704
SIZE_STEP = 32

pipe = None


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
            # Constant quality, but held to MAX_BIT_RATE by x264's rate buffer (VBV). A small
            # buffer keeps the burst it allows at the start from pushing a short Video over.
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


def upload(url, video):
    request = urllib.request.Request(
        url, data=video, method="PUT", headers={"Content-Type": "video/mp4"}
    )
    with urllib.request.urlopen(request, timeout=300):
        pass


app = runpod.App(APP_NAME)


@app.queue(name=ENDPOINT_NAME)
def generate_video(**job_input):
    import torch
    from PIL import Image

    prompt = job_input["prompt"].strip()
    seed = job_input.get("seed", secrets.randbelow(MAX_SEED + 1))
    image = Image.open(io.BytesIO(base64.b64decode(job_input["image_base64"]))).convert("RGB")
    width, height = video_size(*image.size)
    output = pipe(
        image=image.resize((width, height), Image.Resampling.LANCZOS),
        prompt=prompt,
        height=height,
        width=width,
        num_frames=FRAMES,
        num_inference_steps=STEPS,
        guidance_scale=GUIDANCE,
        generator=torch.Generator("cpu").manual_seed(seed),
    )
    video = encode_mp4(output.frames[0], FPS)
    upload(job_input["upload_url"], video)
    return {
        "width": width, "height": height, "frames": FRAMES, "fps": FPS,
        "seed": seed, "prompt": prompt, "size_bytes": len(video),
    }
