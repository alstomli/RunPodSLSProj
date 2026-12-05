"""The Worker: generates Images with FLUX.1-dev for the Endpoint. See README.md."""

import base64
import hashlib
import io
import os
import re
import secrets
from pathlib import Path

# Must be set before any Hugging Face library is imported.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

import runpod

MODEL_ID = "black-forest-labs/FLUX.1-dev"
APP_NAME = "flux-image-worker"
ENDPOINT_NAME = "flux_dev_worker_v2"
CACHE_ROOT = Path("/runpod-volume/huggingface-cache/hub")

# The paper-cut adapter (a LoRA on FLUX.1-dev). Only "true" attaches it; README.md says more.
# The Endpoint's IMAGE_ADAPTER is set from the first line. Keep these three plain NAME = "string"
# lines, for the deploy script to read the way it reads APP_NAME.
IMAGE_ADAPTER = "true"
ADAPTER_FILE = "jianzhi_flux_v1_000001750.safetensors"
ADAPTER_SHA256 = "6eee7dcc8caf1ea007b065d090d6cb2cc3f5d0acdc3c7db8e21376853c303aab"
ADAPTER_NAME = "jianzhi"
# Uploaded with the code by a deploy; git ignores it and .runpodignore lets it through.
ADAPTER_DIR = Path(__file__).resolve().parent / "adapters"

# Runpod's own logger: on an Endpoint it writes the same levelled JSON lines as the runtime.
log = runpod.RunPodLogger()

MIN_SIZE, MAX_SIZE, SIZE_STEP = 256, 1536, 16
MAX_STEPS = 50
MAX_GUIDANCE = 20.0
MAX_SEED = 2**32 - 1
FIELDS = {"prompt", "width", "height", "steps", "guidance", "seed"}

pipe = None
# True once start_worker has attached the adapter; only then are prompts rewritten.
adapter_loaded = False

# "jianzhi style", with the "in", "in a" or "in the" that may lead it ("a cat in jianzhi style").
TRIGGER = re.compile(r"(?:\bin\s+(?:(?:a|an|the)\s+)?)?\bjianzhi\s+style\b", re.IGNORECASE)
# What removing the phrase can leave at either end: spaces, commas, semicolons, colons and a lone
# full stop (", plain white background" takes their place). An ellipsis, "?", "!" or anything
# else there is the User's own and stays.
LEFT_AT_ENDS = re.compile(r"^(?:[ ,;:]|\.(?!\.))+|(?:[ ,;:]|(?<!\.)\.)+$")


def _integer(job_input, name, default, low, high):
    value = job_input.get(name, default)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    if not low <= value <= high:
        raise ValueError(f"{name} must be between {low} and {high}")
    return value


def validate(job_input):
    """Return complete settings, or raise ValueError describing the problem."""
    if not isinstance(job_input, dict):
        raise ValueError("input must be an object")
    unknown = sorted(set(job_input) - FIELDS)
    if unknown:
        raise ValueError(f"unknown input fields: {', '.join(unknown)}")

    prompt = job_input.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("prompt must be a non-empty string")

    settings = {"prompt": prompt.strip()}
    for name in ("width", "height"):
        settings[name] = _integer(job_input, name, 1024, MIN_SIZE, MAX_SIZE)
        if settings[name] % SIZE_STEP:
            raise ValueError(f"{name} must be divisible by {SIZE_STEP}")
    settings["steps"] = _integer(job_input, "steps", 28, 1, MAX_STEPS)

    guidance = job_input.get("guidance", 3.5)
    if isinstance(guidance, bool) or not isinstance(guidance, (int, float)):
        raise ValueError("guidance must be a number")
    if not 0 <= guidance <= MAX_GUIDANCE:
        raise ValueError(f"guidance must be between 0 and {MAX_GUIDANCE}")
    settings["guidance"] = float(guidance)

    settings["seed"] = _integer(
        job_input, "seed", secrets.randbelow(MAX_SEED + 1), 0, MAX_SEED
    )
    return settings


def rewrite_prompt(prompt):
    """Return the form the adapter was tested with if the prompt says "jianzhi style", else it unchanged.

    Every occurrence of the phrase goes, and the commas and spaces it leaves behind with it. A prompt
    that was only the phrase becomes a paper-cut with no subject.
    """
    if not TRIGGER.search(prompt):
        return prompt
    rest = TRIGGER.sub(" ", prompt)
    rest = re.sub(r"\s+", " ", rest)
    rest = re.sub(r"\s+([,;.!?])", r"\1", rest)
    rest = re.sub(r"([,;])(?:\s*[,;])+", r"\1", rest)  # a doubled comma where the phrase sat
    rest = LEFT_AT_ENDS.sub("", rest)
    subject = f" of {rest}" if rest else ""
    return f"jianzhi style, red Chinese paper-cut{subject}, plain white background"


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
    from diffusers import FluxPipeline

    print(f"Loading {MODEL_ID} from {snapshot}")
    loaded = FluxPipeline.from_pretrained(
        snapshot, torch_dtype=torch.bfloat16, local_files_only=True
    ).to("cuda")
    print(f"Model loaded: {torch.cuda.memory_allocated() / 1e9:.1f} GB on GPU")
    return loaded


def generate(settings, prompt):
    import torch

    image = pipe(
        prompt,
        width=settings["width"],
        height=settings["height"],
        num_inference_steps=settings["steps"],
        guidance_scale=settings["guidance"],
        max_sequence_length=512,
        generator=torch.Generator("cpu").manual_seed(settings["seed"]),
    ).images[0]
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode("ascii")


app = runpod.App(APP_NAME)


@app.queue(
    name=ENDPOINT_NAME,
    gpu=[
        runpod.GpuGroup.AMPERE_48,
        runpod.GpuGroup.ADA_48_PRO,
        runpod.GpuGroup.AMPERE_80,
        runpod.GpuGroup.BLACKWELL_96,
        runpod.GpuGroup.ADA_80_PRO,
    ],
    workers=(0, 2),
    idle_timeout=60,
    execution_timeout_ms=300_000,
    container_disk_gb=20,
    flashboot=True,
    min_cuda_version="12.8",
    model=runpod.Model(MODEL_ID),
    env={
        "HF_TOKEN": runpod.Secret("hf_token"),
        # Seconds a Worker has to load FLUX before Runpod stops it; the decorator has no setting.
        "RUNPOD_INIT_TIMEOUT": "900",
        "IMAGE_ADAPTER": IMAGE_ADAPTER,
    },
)
def generate_image(**job_input):
    try:
        settings = validate(job_input)
    except ValueError as error:
        # Runpod logs a returned error only at debug level, so say it here.
        log.warn(f"Job refused: {error}")
        return {"error": str(error)}
    # Only the pipeline sees the rewritten prompt; the result keeps the User's own words.
    prompt = rewrite_prompt(settings["prompt"]) if adapter_loaded else settings["prompt"]
    return {"image_base64": generate(settings, prompt), **settings}


def attach_adapter(loaded):
    """Attach the paper-cut adapter at strength 1.0, without fusing it into FLUX.1-dev."""
    path = ADAPTER_DIR / ADAPTER_FILE
    if not path.is_file():
        raise RuntimeError(
            f"IMAGE_ADAPTER is true but {path} is missing. Check that the deploy uploaded "
            f"worker/adapters/{ADAPTER_FILE} (see README.md), or deploy with IMAGE_ADAPTER false."
        )
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    if digest.hexdigest() != ADAPTER_SHA256:
        raise RuntimeError(
            f"IMAGE_ADAPTER is true but {path} has SHA-256 {digest.hexdigest()}, not the pinned "
            f"ADAPTER_SHA256 {ADAPTER_SHA256}. Check that the deploy uploaded the right "
            "adapter file (see README.md), or deploy with IMAGE_ADAPTER false."
        )
    loaded.load_lora_weights(str(path), adapter_name=ADAPTER_NAME)


@generate_image.init
def start_worker():
    global pipe, adapter_loaded
    pipe = load_pipeline()
    adapter_loaded = False
    if os.environ.get("IMAGE_ADAPTER") == "true":
        attach_adapter(pipe)
        adapter_loaded = True
        print(f"Paper-cut adapter loaded: {ADAPTER_FILE}")
    else:
        print("Paper-cut adapter not loaded: IMAGE_ADAPTER is not true")
