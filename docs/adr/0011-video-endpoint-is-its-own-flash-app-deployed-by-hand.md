# The Video Endpoint is its own flash App in `video-worker/`, deployed by hand

The Video Endpoint runs Wan2.2-TI2V-5B and is declared in its own flash App in `video-worker/`, not as a second `@app.queue` function next to the Image Endpoint in `worker/`. Its Owner deploys it by hand with `rp flash deploy` from that folder, while the Image Endpoint keeps its Deploy endpoint workflow. We chose a separate App so the two Endpoints, which have different models, dependencies, GPU needs and release pace, can be changed, tested and deployed without touching each other. A deploy of one can never recreate or delete the other (deploys match Endpoints by name within an App, see Consequences). Deploy automation for the Video Endpoint was left out to keep this change small. Adding it later is cheap.

## Considered Options

- **A second Endpoint in the existing App**: one deploy command for both Endpoints, but every Video change would redeploy the Image Endpoint, and both would share one requirements file.
- **Deploy the Video Endpoint from CI too**: consistent with the Image Endpoint, but more Owner setup (keys, required checks) before the first Video can be made.

## Consequences

- Everything ADR 0009 says about the Worker applies to `video-worker/` separately, and these hold for each App on its own:
  - Its Endpoint's settings (GPU pools, workers, timeouts, Model, secrets) live in its decorator, not in the console. A change made in the console may be overwritten by the next deploy.
  - Its versions and runtime image are pinned in its own `pins.env`, which its tests and its Endpoint deploy both read.
  - Deploys match Endpoints by name within the App's flash environment: renaming or removing a decorated function makes the next deploy delete that Endpoint and create one with a new id, which the web app's Endpoint id must then follow.
  - The Hugging Face token is a Runpod secret named in its decorator; Runpod uses it to stage the gated weights before a Worker starts. Our code never downloads.
- The web app reads two Endpoint ids from configuration, one for the Image Endpoint and one for the Video Endpoint.
- `video-worker/` has its own `.local()` unit tests, run in CI as a required check on `main` (ADR 0005). Nothing deploys it automatically, so after a merge the Owner deploys it by hand.
