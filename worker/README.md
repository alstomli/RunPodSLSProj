# Worker

The Worker: the container that Runpod starts to process Jobs for the Endpoint, generating Images
with FLUX.1-dev (terms in `../GLOSSARY.md`). This folder holds everything that goes into or tests
the Worker image.

## Layout

- `handler.py` the Worker's code: checks a Job's settings and generates the Image
- `requirements.txt` the Python libraries installed into the image, on top of the base image's PyTorch
- `Dockerfile` the image definition
- `.dockerignore` an allow-list, so the image build sees only `handler.py` and `requirements.txt`
- `test_handler.py` the handler's tests

The limits in `handler.py` (`MIN_SIZE`, `MAX_STEPS` and so on) are also the web form's:
`../web/test/worker-limits.test.ts` reads this file and fails when the two differ, and a pull
request that changes `handler.py` runs the web app's `check` job for that reason.

## Tests

Run them from this folder (`worker/`):

```sh
python -m unittest test_handler
```

With pytest installed, the same from this folder is `python -m pytest test_handler.py`.

The handler's tests need PyTorch, Pillow and `runpod`, so on a machine without them they stop with
an import error, which is expected; run them in the Worker image.

## Building the image

Build with this folder as the context:

```sh
docker build -t <docker hub user>/<image name>:<tag> worker
```

from the repo root, or `docker build -t <docker hub user>/<image name>:<tag> .` from here. The base image is several
gigabytes. The Endpoint runs an image the Owner pushes by hand; nothing in this repository builds
or deploys it.
