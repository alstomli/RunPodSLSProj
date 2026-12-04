# The Worker is deployed with `rp flash deploy` on Runpod's runtime container image, pinned by tag

The Worker is declared in `worker/handler.py` with the `runpod` package's `App` and `@app.queue`, and the Owner deploys it by hand with `rp flash deploy`, which uploads our code and creates or updates the Endpoint from the decorator's arguments. It runs on Runpod's generic `runpod/queue-gpu` container image, which already has Python, PyTorch and Runpod's runtime, so we no longer build or push a container image of our own. We chose this over the classic `runpod.serverless.start` handler in a Docker image we push ourselves, and over flash with our own container image (`image=`): the generic one needs no Dockerfile and installs nothing when a Worker starts, while our own would make Runpod's launcher replace its command and pip-install the runtime during every Cold start unless we baked the runtime in. The project exists to learn the `runpod` package, so taking its intended path is the point. The runtime container image is pinned with `RUNPOD_RUNTIME_TAG` at deploy time, never left at `latest`, for the reason ADR 0007 pins the web pod: a Worker started later must run what was tested.

## Consequences

- The Endpoint's settings (GPU pools, workers, timeouts, Model, secrets) live in the decorator, not in the console. A change made in the console may be overwritten by the next deploy.
- The decorator cannot set an init timeout or exclude one GPU type inside a pool, so those are whatever Runpod sets. Check them after a deploy.
- Deploys match Endpoints by name within the App's flash environment: renaming or removing the decorated function makes the next deploy delete that Endpoint and create one with a new id, which `RUNPOD_ENDPOINT_ID` in the web app must then follow.
- Our code reaches Workers through Runpod's network storage, so the Endpoint runs only in the data centers the SDK lists as having it (11 at `runpod` 2.4.1).
- The Hugging Face token is a Runpod secret named in the decorator; Runpod uses it to stage the gated FLUX weights before a Worker starts. Our code still never downloads.
- The handler's unit tests call the function with `.local()`, which skips Runpod's runtime, so how a Job's input becomes arguments and how an `{"error": ...}` result becomes a failed Job are checked only against a deployed Endpoint.
