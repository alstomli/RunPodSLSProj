# The Video Endpoint is its own flash App in `video-worker/`, deployed by hand

The Video Endpoint runs Wan2.2-TI2V-5B and is declared in its own flash App in `video-worker/`, not as a second `@app.queue` function next to the Image Endpoint in `worker/`. Its Owner deploys it by hand with `rp flash deploy` from that folder, while the Image Endpoint keeps its Deploy endpoint workflow. We chose a separate App so the two Endpoints, which have different models, dependencies, GPU needs and release pace, can be changed, tested and deployed without touching each other. A deploy of one can never recreate or delete the other (ADR 0009 matches Endpoints by name within an App). Deploy automation for the Video Endpoint was left out to keep this change small. Adding it later is cheap.

## Considered Options

- **A second Endpoint in the existing App**: one deploy command for both Endpoints, but every Video change would redeploy the Image Endpoint, and both would share one requirements file.
- **Deploy the Video Endpoint from CI too**: consistent with the Image Endpoint, but more Owner setup (keys, required checks) before the first Video can be made.

## Consequences

- Everything ADR 0009 says about the Worker applies to `video-worker/` separately: settings live in its decorator, its versions and runtime image are pinned in its own `video-worker/pins.env`, which its tests and its Endpoint deploy both read, renaming its function recreates the Endpoint with a new id, and the Hugging Face token is a Runpod secret named in its decorator.
- The web app reads two Endpoint ids from configuration, one for the Image Endpoint and one for the Video Endpoint.
- `video-worker/` has its own `.local()` unit tests, run in CI as a required check on `main` (ADR 0005). Nothing deploys it automatically, so after a merge the Owner deploys it by hand.
