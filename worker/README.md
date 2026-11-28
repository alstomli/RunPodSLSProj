# Worker

The Worker: the container that Runpod starts to process Jobs for the Endpoint, generating Images
with FLUX.1-dev (terms in `../GLOSSARY.md`). This folder holds everything that goes into or tests
the Worker image, and, apart from it, the command-line client.

## Layout

- `handler.py` the Worker's code: checks a Job's settings and generates the Image
- `requirements.txt` the Python libraries installed into the image, on top of the base image's PyTorch
- `Dockerfile` the image definition
- `.dockerignore` an allow-list, so the image build sees only `handler.py` and `requirements.txt`
- `test_handler.py` the handler's tests
- `client/generate.py` the command-line client: sends one prompt to the Endpoint and saves the PNG.
  It calls the Endpoint and never runs on a Worker, so it stays out of the image
- `client/test_generate.py` the client's tests

The limits in `handler.py` (`MIN_SIZE`, `MAX_STEPS` and so on) are also the web form's:
`../web/test/worker-limits.test.ts` reads this file and fails when the two differ, and a pull
request that changes `handler.py` runs the web app's `check` job for that reason.

## Tests

Run them from this folder (`worker/`):

```sh
python -m unittest discover -s client
python -m unittest test_handler
```

With pytest installed, the same two from this folder are `python -m pytest client` and
`python -m pytest test_handler.py`.

The client's tests need only `requests` and run anywhere. The handler's tests need PyTorch, Pillow
and `runpod`, so on a machine without them they stop with an import error, which is expected; run
them in the Worker image.

## Building the image

Build with this folder as the context:

```sh
docker build -t <docker hub user>/<image name>:<tag> worker
```

from the repo root, or `docker build -t <docker hub user>/<image name>:<tag> .` from here. The base image is several
gigabytes. The Endpoint runs an image the Owner pushes by hand; nothing in this repository builds
or deploys it.

## The client

Run it from this folder:

```sh
python client/generate.py "a lighthouse at dusk" --steps 28
```

`python client/generate.py --help` lists the options. The PNG is saved to `images/<job id>.png`
under the directory you run the command from (so `worker/images/` here), unless `--output` names
another path. Git ignores `worker/images/` and `worker/client/images/`.

The client reads two environment variables and stops with a message if either is missing:

| Variable | What it holds |
|---|---|
| `RUNPOD_API_KEY` | The Runpod API key |
| `RUNPOD_ENDPOINT_ID` | The Endpoint to send the Job to |

It reads them from the process environment only and loads no file, so set them in your shell
first. If you keep them in an untracked `.env`, keep it in this folder (`worker/.env`): git ignores
it, and the allow-list keeps it out of the image. A `.env` left at the repo root from before the
Worker moved here is not found by anything; move it by hand.
