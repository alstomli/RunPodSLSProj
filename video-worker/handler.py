"""The Video Worker: makes Videos with Wan2.2-TI2V-5B for the Video Endpoint. See README.md."""

import base64
import io
import os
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

pipe = None


def encode_mp4(frames, fps):
    import av
    import numpy as np

    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "video.mp4")
        with av.open(path, mode="w", format="mp4", options={"movflags": "+faststart"}) as container:
            stream = container.add_stream("libx264", rate=fps)
            stream.height, stream.width = frames.shape[1:3]
            stream.pix_fmt = "yuv420p"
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
    from PIL import Image

    image = Image.open(io.BytesIO(base64.b64decode(job_input["image_base64"]))).convert("RGB")
    output = pipe(
        image=image,
        prompt=job_input["prompt"],
        height=image.height,
        width=image.width,
        num_frames=FRAMES,
        num_inference_steps=STEPS,
    )
    upload(job_input["upload_url"], encode_mp4(output.frames[0], FPS))
    return {}
