"""Job seam: a Job's input goes in, a result and an uploaded MP4 come out. Only the pipeline is fake.

The upload URL is a local HTTPS server with a self-signed certificate that the tests trust. See
README.md for how to run these and what `.local()` leaves untested.
"""

import base64
import contextlib
import datetime
import io
import ipaddress
import os
import socket
import ssl
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import av
import numpy as np
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from PIL import Image

import handler


def png_base64(width, height, colour=(200, 100, 50)):
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), colour).save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode("ascii")


class FakePipeline:
    """Returns frames as the real pipeline does with output_type="np": floats in [0, 1]."""

    def __init__(self, noise=False):
        self.calls = []
        self.noise = noise

    def __call__(self, **kwargs):
        self.calls.append(kwargs)
        shape = (kwargs["num_frames"], kwargs["height"], kwargs["width"], 3)
        if self.noise:
            frames = np.random.default_rng(0).random(shape, dtype=np.float32)
        else:
            frames = np.full(shape, 0.5, dtype=np.float32)
        return SimpleNamespace(frames=[frames])


def self_signed_certificate(folder):
    """Write a certificate for localhost and 127.0.0.1 and its key; return their paths."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(key.public_key()), critical=False
        )
        .sign(key, hashes.SHA256())
    )
    cert_path, key_path = Path(folder) / "cert.pem", Path(folder) / "key.pem"
    cert_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return cert_path, key_path


class UploadServer:
    """Stands in for a signed upload URL: records each request and answers with self.status."""

    def __init__(self, cert_path, key_path):
        self.requests = []
        self.status = 200
        self.response_body = None
        server = self

        class Handler(BaseHTTPRequestHandler):
            def do_PUT(self):
                length = int(self.headers.get("Content-Length", 0))
                server.requests.append(
                    SimpleNamespace(
                        method="PUT", path=self.path, headers=self.headers,
                        body=self.rfile.read(length),
                    )
                )
                body = server.response_body or (
                    b'{"Key": "videos/u/v.mp4"}' if server.status < 400 else b'{"error": "no"}'
                )
                self.send_response(server.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert_path, key_path)
        self.httpd.socket = context.wrap_socket(self.httpd.socket, server_side=True)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        port = self.httpd.server_address[1]
        self.url = f"https://localhost:{port}/object/upload/sign/videos/u/v.mp4?token=secret-token"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class JobTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cert_path, key_path = self_signed_certificate(temp.name)
        patcher = mock.patch.dict(os.environ, {"SSL_CERT_FILE": str(cert_path)})
        patcher.start()
        cls.addClassCleanup(patcher.stop)
        cls.server = UploadServer(cert_path, key_path)
        cls.addClassCleanup(cls.server.close)

    def setUp(self):
        self.server.requests.clear()
        self.server.status = 200
        self.server.response_body = None
        self.use_pipeline(FakePipeline())

    def use_pipeline(self, pipe):
        self.pipe = pipe
        patcher = mock.patch.object(handler, "pipe", pipe)
        patcher.start()
        self.addCleanup(patcher.stop)

    def job(self, **overrides):
        job_input = {
            "image_base64": png_base64(1024, 576),
            "prompt": "a cat walks",
            "seed": 7,
            "upload_url": self.server.url,
        }
        job_input.update(overrides)
        return job_input

    def run_job(self, **job_input):
        """Run one Job, keeping what it printed (a Worker's log) in self.worker_log."""
        printed, errors = io.StringIO(), io.StringIO()
        try:
            with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(errors):
                return handler.generate_video.local(**job_input)
        finally:
            self.worker_log = printed.getvalue()
            self.worker_errors = errors.getvalue()

    def uploaded_video(self):
        (request,) = self.server.requests
        return request.body

    def test_a_job_uploads_an_h264_mp4_of_121_frames_at_24_fps(self):
        self.run_job(**self.job())

        (request,) = self.server.requests
        self.assertEqual(request.method, "PUT")
        self.assertEqual(request.path, "/object/upload/sign/videos/u/v.mp4?token=secret-token")
        self.assertEqual(request.headers["Content-Type"], "video/mp4")
        with av.open(io.BytesIO(request.body)) as container:
            (stream,) = container.streams.video
            self.assertEqual(container.format.name.split(",")[0], "mov")
            self.assertEqual(stream.codec_context.name, "h264")
            self.assertEqual(stream.codec_context.pix_fmt, "yuv420p")
            self.assertEqual(stream.average_rate, 24)
            self.assertEqual(sum(1 for _ in container.decode(stream)), 121)

    def test_the_result_is_facts_about_the_uploaded_video_and_no_file(self):
        result = self.run_job(**self.job(image_base64=png_base64(1280, 704), prompt="  a cat walks "))
        self.assertEqual(
            result,
            {
                "width": 1280, "height": 704, "frames": 121, "fps": 24, "seed": 7,
                "prompt": "a cat walks", "size_bytes": len(self.uploaded_video()),
            },
        )

    def test_the_settings_reach_the_pipeline(self):
        self.run_job(**self.job(prompt="  a cat walks ", seed=7))
        (call,) = self.pipe.calls
        self.assertEqual(call["prompt"], "a cat walks")
        self.assertEqual(call["num_frames"], 121)
        self.assertEqual(call["num_inference_steps"], 50)
        self.assertEqual(call["guidance_scale"], 5.0)
        self.assertEqual(call["generator"].initial_seed(), 7)

    def test_a_missing_seed_is_random_and_the_returned_one_is_used(self):
        job_input = self.job()
        del job_input["seed"]
        results = [self.run_job(**job_input) for _ in range(3)]
        self.assertGreater(len({r["seed"] for r in results}), 1)
        for result, call in zip(results, self.pipe.calls):
            self.assertTrue(0 <= result["seed"] <= 2**32 - 1)
            self.assertEqual(call["generator"].initial_seed(), result["seed"])

    def test_bad_input_names_the_field_and_reaches_neither_the_pipeline_nor_the_upload_url(self):
        jpeg = io.BytesIO()
        Image.new("RGB", (64, 64)).save(jpeg, format="JPEG")
        cases = [("stpes", {"stpes": 5})]
        values = {
            "prompt": [None, "", "  \n", 1, ["a cat"]],
            "seed": [-1, 2**32, 1.5, "7", False, None],
            "image_base64": [
                None, 1, "", "not base64!",
                base64.b64encode(b"not an image").decode(),
                base64.b64encode(jpeg.getvalue()).decode(),
                png_base64(64 * 16, 64),
                png_base64(64, 64 * 16),
            ],
            "upload_url": [
                None, 1, "", "not a url", "http://localhost/upload", "ftp://localhost/upload",
                "https://", "https:///upload",
            ],
        }
        cases = [(field, self.job(**overrides)) for field, overrides in cases]
        for field, bad_values in values.items():
            cases += [(field, self.job(**{field: value})) for value in bad_values]
        for field in ("prompt", "image_base64", "upload_url"):
            job_input = self.job()
            del job_input[field]
            cases.append((field, job_input))
        for field, job_input in cases:
            with self.subTest(field=field, value=str(job_input.get(field))[:40]):
                result = self.run_job(**job_input)
                self.assertEqual(list(result), ["error"])
                self.assertIn(field, result["error"])
        self.assertEqual(self.pipe.calls, [])
        self.assertEqual(self.server.requests, [])

    def test_limits_are_inclusive(self):
        for overrides in (
            {"seed": 0},
            {"seed": 2**32 - 1},
            {"image_base64": png_base64(128 * 8, 128)},
            {"image_base64": png_base64(128, 128 * 8)},
        ):
            with self.subTest(overrides=overrides):
                self.assertNotIn("error", self.run_job(**self.job(**overrides)))

    def test_a_refused_job_logs_its_reason_but_not_the_prompt(self):
        result = self.run_job(**self.job(prompt="a secret garden", seed=-1))

        self.assertEqual(result, {"error": "seed must be between 0 and 4294967295"})
        self.assertEqual(
            self.worker_log, "WARN   | Job refused: seed must be between 0 and 4294967295\n"
        )

    def test_a_refused_upload_fails_the_job_saying_so(self):
        for status in (400, 403, 413, 500):
            with self.subTest(status=status):
                self.server.status = status
                result = self.run_job(**self.job(prompt="a secret garden"))
                self.assertEqual(
                    result, {"error": f"Uploading the Video was refused: HTTP {status}"}
                )
                self.assertEqual(
                    self.worker_log,
                    f"ERROR  | Job failed: Uploading the Video was refused: HTTP {status}\n",
                )

    def test_storages_reason_for_a_refusal_is_passed_on(self):
        self.server.status = 400
        self.server.response_body = (
            b'{"statusCode": "413", "error": "Payload too large",'
            b' "message": "The object exceeded the maximum allowed size"}'
        )
        result = self.run_job(**self.job())
        self.assertEqual(
            result,
            {
                "error": "Uploading the Video was refused: HTTP 400: "
                "The object exceeded the maximum allowed size"
            },
        )

    def test_an_upload_url_that_cannot_be_reached_fails_the_job_saying_so(self):
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            port = unused.getsockname()[1]
        url = f"https://127.0.0.1:{port}/object/upload/sign/videos/u/v.mp4?token=secret-token"
        result = self.run_job(**self.job(upload_url=url, prompt="a secret garden"))

        self.assertEqual(list(result), ["error"])
        self.assertTrue(result["error"].startswith("Uploading the Video failed: "), result)
        self.assertNotIn("secret-token", result["error"])
        self.assertTrue(self.worker_log.startswith("ERROR  | Job failed: Uploading"))
        self.assertNotIn("secret", self.worker_log)

    def test_a_pipeline_failure_fails_the_job_without_uploading(self):
        self.use_pipeline(mock.Mock(side_effect=RuntimeError("CUDA out of memory")))
        result = self.run_job(**self.job(prompt="a secret garden"))

        self.assertEqual(result, {"error": "Making the Video failed: CUDA out of memory"})
        self.assertEqual(self.server.requests, [])
        self.assertEqual(
            self.worker_log, "ERROR  | Job failed: Making the Video failed: CUDA out of memory\n"
        )
        self.assertIn("Traceback", self.worker_errors)
        self.assertNotIn("secret", self.worker_errors)

    def test_a_successful_job_logs_how_long_making_the_video_took_and_the_gpu_memory_peak(self):
        with (
            mock.patch("torch.cuda.is_available", return_value=True),
            mock.patch("torch.cuda.reset_peak_memory_stats") as reset,
            mock.patch("torch.cuda.max_memory_allocated", return_value=38_400_000_000),
        ):
            self.run_job(**self.job())

        reset.assert_called_once()
        self.assertRegex(
            self.worker_log, r"^INFO   \| Video made in \d+\.\d s, GPU memory peak 38\.4 GB\n$"
        )

    def test_without_a_gpu_the_log_says_so(self):
        with mock.patch("torch.cuda.is_available", return_value=False):
            self.run_job(**self.job())

        self.assertRegex(self.worker_log, r"GPU memory peak no GPU\n$")

    def test_a_successful_job_logs_nothing_about_its_prompt(self):
        self.run_job(**self.job(prompt="a secret garden"))
        self.assertNotIn("secret", self.worker_log)
        self.assertNotIn("garden", self.worker_log)

    def test_the_video_keeps_the_source_images_shape_at_about_1280_by_704_pixels(self):
        for source, size in (
            ((1280, 704), (1280, 704)),
            ((704, 1280), (704, 1280)),
            ((1024, 1024), (928, 928)),
            ((1024, 576), (1248, 704)),
            ((576, 1024), (704, 1248)),
        ):
            with self.subTest(source=source):
                self.server.requests.clear()
                self.pipe.calls.clear()
                self.run_job(**self.job(image_base64=png_base64(*source)))

                (call,) = self.pipe.calls
                self.assertEqual((call["width"], call["height"]), size)
                self.assertEqual(call["image"].size, size)
                self.assertEqual(call["image"].mode, "RGB")
                with av.open(io.BytesIO(self.uploaded_video())) as container:
                    stream = container.streams.video[0]
                    self.assertEqual((stream.width, stream.height), size)

    def test_the_mp4_starts_with_its_index_so_browsers_can_play_it_while_it_loads(self):
        self.run_job(**self.job())
        video = self.uploaded_video()
        self.assertLess(video.index(b"moov"), video.index(b"mdat"))

    def test_the_bit_rate_is_capped_at_about_15_mbps_even_for_noise(self):
        self.use_pipeline(FakePipeline(noise=True))
        self.run_job(**self.job())
        seconds = 121 / 24
        bits_per_second = len(self.uploaded_video()) * 8 / seconds
        self.assertLess(bits_per_second, 15_000_000 * 1.1)
        self.assertGreater(
            bits_per_second, 10_000_000,
            "noise this size needs far more than the cap uncapped, so the cap did the work",
        )


class StartupTests(unittest.TestCase):
    """Finding the cached model cannot be reached through a Job."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.model = self.root / "models--Wan-AI--Wan2.2-TI2V-5B-Diffusers"

    def add_snapshot(self, name, complete=True):
        folder = self.model / "snapshots" / name
        folder.mkdir(parents=True)
        if complete:
            (folder / "model_index.json").write_text("{}")

    def set_main(self, name):
        (self.model / "refs").mkdir(parents=True)
        (self.model / "refs" / "main").write_text(f"{name}\n")

    def resolve(self):
        return handler.resolve_snapshot(cache_root=self.root).name

    def test_prefers_the_main_reference(self):
        self.add_snapshot("aaa")
        self.add_snapshot("bbb")
        self.set_main("bbb")
        self.assertEqual(self.resolve(), "bbb")

    def test_falls_back_to_the_first_usable_snapshot(self):
        self.add_snapshot("aaa", complete=False)
        self.add_snapshot("bbb")
        self.set_main("gone")
        self.assertEqual(self.resolve(), "bbb")

    def test_missing_model_says_what_to_check(self):
        with self.assertRaisesRegex(RuntimeError, "model=.*hf_token"):
            self.resolve()

    def test_the_init_hook_loads_the_pipeline_once_for_the_worker(self):
        loaded = FakePipeline()
        with mock.patch.object(handler, "load_pipeline", return_value=loaded) as load, \
                mock.patch.object(handler, "pipe", None):
            handler.start_worker()
            self.assertIs(handler.pipe, loaded)
        load.assert_called_once_with()


class EndpointTests(unittest.TestCase):
    """The Video Endpoint's settings, which a deploy sends to Runpod from the decorator."""

    spec = handler.generate_video.spec

    def test_it_uses_the_image_endpoints_48_80_and_96_gb_gpu_pools(self):
        self.assertEqual(
            set(self.spec.gpu),
            {"AMPERE_48", "ADA_48_PRO", "AMPERE_80", "ADA_80_PRO", "BLACKWELL_96"},
        )

    def test_it_scales_to_zero_and_runs_at_most_one_worker(self):
        self.assertEqual(self.spec.workers, (0, 1))
        self.assertEqual(self.spec.idle_timeout, 60)

    def test_a_job_fails_after_about_15_minutes(self):
        self.assertEqual(self.spec.execution_timeout_ms, 900_000)

    def test_workers_get_time_to_load_the_model_before_runpod_stops_them(self):
        init_timeout = self.spec.env["RUNPOD_INIT_TIMEOUT"]
        self.assertIsInstance(init_timeout, str)
        self.assertGreaterEqual(
            int(init_timeout), 600,
            "Runpod's default of 420 s is too short, and the decorator has no init timeout setting",
        )

    def test_runpod_stages_wan22_with_the_hugging_face_token_secret(self):
        self.assertEqual(self.spec.model.reference, "Wan-AI/Wan2.2-TI2V-5B-Diffusers")
        token = self.spec.env["HF_TOKEN"]
        self.assertEqual((type(token).__name__, token.name), ("Secret", "hf_token"))


if __name__ == "__main__":
    unittest.main()
