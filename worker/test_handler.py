"""Job seam: a Job's input goes in, a result comes out. Only the pipeline is fake.

See README.md for how to run these and what `.local()` leaves untested.
"""

import base64
import contextlib
import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from PIL import Image

import handler


class FakePipeline:
    def __init__(self):
        self.calls = []
        self.adapters = []

    def load_lora_weights(self, path, *, adapter_name, **kwargs):
        # The real one also takes kwargs; none are expected, so a stray one fails the test.
        self.adapters.append((path, adapter_name, *kwargs.items()))

    def __call__(self, prompt, **kwargs):
        self.calls.append({"prompt": prompt, **kwargs})
        image = Image.new("RGB", (kwargs["width"], kwargs["height"]), (10, 20, 30))
        return SimpleNamespace(images=[image])


class JobTests(unittest.TestCase):
    def setUp(self):
        self.pipe = FakePipeline()
        patcher = mock.patch.object(handler, "pipe", self.pipe)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_job(self, **job_input):
        """Run one Job, keeping what it printed (a Worker's log) in self.worker_log."""
        printed = io.StringIO()
        try:
            with contextlib.redirect_stdout(printed):
                return handler.generate_image.local(**job_input)
        finally:
            self.worker_log = printed.getvalue()

    def test_prompt_only_uses_defaults(self):
        result = self.run_job(prompt="  a cat ")
        seed = result.pop("seed")
        result.pop("image_base64")
        self.assertEqual(
            result,
            {"prompt": "a cat", "width": 1024, "height": 1024, "steps": 28, "guidance": 3.5},
        )
        self.assertIsInstance(seed, int)
        self.assertTrue(0 <= seed <= 2**32 - 1)

    def test_result_is_a_png_of_the_requested_size(self):
        result = self.run_job(prompt="a cat", width=512, height=768)
        data = base64.b64decode(result["image_base64"], validate=True)
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            self.assertEqual((image.format, image.size), ("PNG", (512, 768)))
            self.assertEqual(image.getpixel((0, 0)), (10, 20, 30))

    def test_settings_reach_the_pipeline_and_are_returned(self):
        settings = {
            "prompt": "a cat", "width": 512, "height": 768,
            "steps": 10, "guidance": 2.0, "seed": 7,
        }
        result = self.run_job(**settings)
        result.pop("image_base64")
        self.assertEqual(result, settings)

        (call,) = self.pipe.calls
        self.assertEqual(call["prompt"], "a cat")
        self.assertEqual((call["width"], call["height"]), (512, 768))
        self.assertEqual(call["num_inference_steps"], 10)
        self.assertEqual(call["guidance_scale"], 2.0)
        self.assertEqual(call["generator"].initial_seed(), 7)

    def test_missing_seed_is_random_and_the_returned_one_is_used(self):
        results = [self.run_job(prompt="x", width=256, height=256) for _ in range(5)]
        self.assertGreater(len({r["seed"] for r in results}), 1)
        for result, call in zip(results, self.pipe.calls):
            self.assertEqual(call["generator"].initial_seed(), result["seed"])

    def test_limits_are_inclusive(self):
        for extra in (
            {"width": 256, "height": 256},
            {"width": 1536, "height": 1536},
            {"steps": 1},
            {"steps": 50},
            {"guidance": 0},
            {"guidance": 20},
            {"seed": 0},
            {"seed": 2**32 - 1},
        ):
            with self.subTest(extra=extra):
                self.assertIn("image_base64", self.run_job(prompt="x", **extra))

    def test_bad_input_names_the_field_and_never_reaches_the_pipeline(self):
        cases = [
            ("prompt", {}),
            ("prompt", {"prompt": None}),
            ("prompt", {"prompt": "  "}),
            ("prompt", {"prompt": 1}),
            ("stpes", {"prompt": "x", "stpes": 5}),
        ]
        values = {
            "width": [240, 1552, 1000, "1024", True, None, 512.0],
            "height": [240, 1552, 1000, "1024", True, None, 512.0],
            "steps": [0, 51, 1.5, "5", True, None],
            "guidance": [-1, 20.5, float("nan"), float("inf"), "high", True, None],
            "seed": [-1, 2**32, 1.5, "7", False, None],
        }
        for field, bad_values in values.items():
            cases += [(field, {"prompt": "x", field: value}) for value in bad_values]
        for field, job_input in cases:
            with self.subTest(job_input=job_input):
                result = self.run_job(**job_input)
                self.assertEqual(list(result), ["error"])
                self.assertIn(field, result["error"])
        self.assertEqual(self.pipe.calls, [])

    def test_refused_job_logs_its_reason_but_not_the_prompt(self):
        result = self.run_job(prompt="a secret garden", width=1000)

        self.assertEqual(result, {"error": "width must be divisible by 16"})
        self.assertEqual(self.worker_log, "WARN   | Job refused: width must be divisible by 16\n")

    def test_queue_function_runs_only_through_runpod(self):
        with self.assertRaisesRegex(TypeError, "runpod queue handle"):
            handler.generate_image(prompt="x")

    def test_pipeline_failure_fails_the_job(self):
        with mock.patch.object(handler, "pipe", side_effect=RuntimeError("out of memory")):
            with self.assertRaisesRegex(RuntimeError, "out of memory"):
                self.run_job(prompt="x")
        # Runpod's runtime logs a raised exception with the Job id and traceback.
        self.assertEqual(self.worker_log, "")


class RewriteTests(JobTests):
    """The "jianzhi style" rewrite, through a Job with the adapter loaded or not."""

    def setUp(self):
        super().setUp()
        self.set_adapter_loaded(True)

    def set_adapter_loaded(self, loaded):
        patcher = mock.patch.object(handler, "adapter_loaded", loaded)
        patcher.start()
        self.addCleanup(patcher.stop)

    def sent(self, prompt):
        """Run a Job and return the prompt that reached the pipeline."""
        self.pipe.calls.clear()
        self.run_job(prompt=prompt)
        return self.pipe.calls[0]["prompt"]

    def test_the_phrase_becomes_the_adapters_form(self):
        self.assertEqual(
            self.sent("a cat on a sofa, jianzhi style"),
            "jianzhi style, red Chinese paper-cut of a cat on a sofa, plain white background",
        )

    def test_the_phrase_matches_in_any_case_at_the_start_middle_or_end(self):
        wanted = "jianzhi style, red Chinese paper-cut of a cat on a sofa, plain white background"
        for prompt in (
            "jianzhi style, a cat on a sofa",
            "Jianzhi Style: a cat on a sofa",
            "a cat jianzhi style on a sofa",
            "a cat on a sofa, Jianzhi  Style",
            "a cat on a sofa, jianzhi style.",
            "  a cat on a sofa in jianzhi style  ",
            "a cat on a sofa in a jianzhi style",
            "a cat on a sofa ;jianzhi style;",
        ):
            with self.subTest(prompt=prompt):
                self.assertEqual(self.sent(prompt), wanted)

    def test_the_phrase_between_commas_leaves_one_comma(self):
        self.assertEqual(
            self.sent("a cat, JIANZHI STYLE, on a sofa"),
            "jianzhi style, red Chinese paper-cut of a cat, on a sofa, plain white background",
        )

    def test_the_users_own_punctuation_at_either_end_is_kept(self):
        for prompt, subject in (
            ("what is this?, jianzhi style", "what is this?"),
            ("a cat!, jianzhi style", "a cat!"),
            ("a cat... jianzhi style", "a cat..."),
            ("jianzhi style, ...a cat", "...a cat"),
            ("jianzhi style, -a cat-", "-a cat-"),
        ):
            with self.subTest(prompt=prompt):
                self.assertEqual(
                    self.sent(prompt),
                    f"jianzhi style, red Chinese paper-cut of {subject}, plain white background",
                )

    def test_the_phrase_twice_is_removed_both_times(self):
        self.assertEqual(
            self.sent("jianzhi style, a cat, jianzhi style"),
            "jianzhi style, red Chinese paper-cut of a cat, plain white background",
        )

    def test_the_phrase_alone_asks_for_a_paper_cut_of_nothing_in_particular(self):
        for prompt in ("jianzhi style", " Jianzhi Style, ", "in jianzhi style"):
            with self.subTest(prompt=prompt):
                self.assertEqual(
                    self.sent(prompt),
                    "jianzhi style, red Chinese paper-cut, plain white background",
                )

    def test_a_word_that_merely_contains_the_phrase_is_not_the_phrase(self):
        for prompt in ("a jianzhi styles book", "xjianzhi style", "jianzhi-style cat"):
            with self.subTest(prompt=prompt):
                self.assertEqual(self.sent(prompt), prompt)

    def test_the_result_keeps_the_prompt_the_user_typed_trimmed(self):
        result = self.run_job(prompt="  A cat, Jianzhi Style  ")
        self.assertEqual(result["prompt"], "A cat, Jianzhi Style")
        self.assertEqual(self.pipe.calls[0]["prompt"].count("Jianzhi"), 0)

    def test_other_settings_still_reach_the_pipeline_and_the_result(self):
        result = self.run_job(prompt="a cat, jianzhi style", width=512, height=768, steps=5,
                              guidance=2, seed=9)
        call = self.pipe.calls[0]
        self.assertEqual((call["width"], call["height"], call["num_inference_steps"]), (512, 768, 5))
        self.assertEqual((call["guidance_scale"], result["seed"]), (2.0, 9))

    def test_unknown_fields_are_still_refused(self):
        result = self.run_job(prompt="a cat, jianzhi style", style="x")
        self.assertEqual(result, {"error": "unknown input fields: style"})
        self.assertEqual(self.pipe.calls, [])

    def test_prompts_without_the_phrase_reach_the_pipeline_unchanged(self):
        for prompt in ("a cat on a sofa", "paper-cut cat", "a papercut cat", "剪纸 猫", "jianzhi", "style"):
            with self.subTest(prompt=prompt):
                self.assertEqual(self.sent(prompt), prompt)

    def test_the_prompt_is_only_trimmed_when_it_has_no_phrase(self):
        self.assertEqual(self.sent("  a  cat,, on a sofa "), "a  cat,, on a sofa")

    def test_with_the_adapter_not_loaded_nothing_is_rewritten(self):
        self.set_adapter_loaded(False)
        self.assertEqual(self.sent("a cat, jianzhi style"), "a cat, jianzhi style")

    def test_the_log_has_neither_the_original_nor_the_rewritten_prompt(self):
        self.run_job(prompt="a secret garden, jianzhi style")
        self.assertNotIn("secret", self.worker_log)
        self.assertNotIn("garden", self.worker_log)
        self.assertNotIn("paper-cut", self.worker_log)


class StartupTests(unittest.TestCase):
    """Finding the cached model cannot be reached through a job."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.model = self.root / "models--black-forest-labs--FLUX.1-dev"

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


class AdapterStartupTests(unittest.TestCase):
    """Worker start, with FLUX.1-dev's loading faked and the adapter a small temporary file."""

    CONTENT = b"not really an adapter"
    CONTENT_SHA256 = "9f75bed0ddc8e46dd6fa4cd1f7440914a262413f6fab9b67bf579f757a693faa"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.adapter = self.folder / handler.ADAPTER_FILE
        self.pipe = FakePipeline()
        for patcher in (
            mock.patch.object(handler, "ADAPTER_DIR", self.folder),
            mock.patch.object(handler, "ADAPTER_SHA256", self.CONTENT_SHA256),
            mock.patch.object(handler, "load_pipeline", return_value=self.pipe),
            mock.patch.object(handler, "pipe", None),
            mock.patch.object(handler, "adapter_loaded", False),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def start(self, image_adapter):
        """Start a Worker with IMAGE_ADAPTER set to image_adapter (None: unset)."""
        env = {} if image_adapter is None else {"IMAGE_ADAPTER": image_adapter}
        printed = io.StringIO()
        with mock.patch.dict("os.environ", env), contextlib.redirect_stdout(printed):
            if image_adapter is None:
                os.environ.pop("IMAGE_ADAPTER", None)
            try:
                handler.start_worker()
            finally:
                self.worker_log = printed.getvalue()
        return handler.pipe

    def test_true_attaches_the_adapter_after_flux_loads(self):
        self.adapter.write_bytes(self.CONTENT)
        pipe = self.start("true")
        self.assertIs(pipe, self.pipe)
        self.assertEqual(self.pipe.adapters, [(str(self.adapter), "jianzhi")])
        self.assertTrue(handler.adapter_loaded)
        self.assertEqual(
            self.worker_log,
            "Paper-cut adapter loaded: jianzhi_flux_v1_000001750.safetensors\n",
        )

    def test_true_with_the_file_missing_stops_the_worker_saying_what_to_check(self):
        with self.assertRaises(RuntimeError) as stopped:
            self.start("true")
        message = str(stopped.exception)
        self.assertIn(str(self.adapter), message)
        self.assertIn("IMAGE_ADAPTER", message)
        self.assertIn("deploy", message)
        self.assertEqual(self.pipe.adapters, [])
        self.assertFalse(handler.adapter_loaded)

    def test_true_with_a_different_file_stops_the_worker_saying_what_to_check(self):
        self.adapter.write_bytes(b"some other adapter")
        with self.assertRaises(RuntimeError) as stopped:
            self.start("true")
        message = str(stopped.exception)
        self.assertIn(str(self.adapter), message)
        self.assertIn("SHA-256", message)
        self.assertIn(self.CONTENT_SHA256, message)
        self.assertIn("deploy", message)
        self.assertEqual(self.pipe.adapters, [])

    def test_anything_but_true_attaches_nothing_and_needs_no_file(self):
        for value in ("false", None, "", "True", "1", "yes"):
            with self.subTest(IMAGE_ADAPTER=value):
                pipe = self.start(value)
                self.assertIs(pipe, self.pipe)
                self.assertEqual(self.pipe.adapters, [])
                self.assertFalse(handler.adapter_loaded)
                self.assertEqual(
                    self.worker_log, "Paper-cut adapter not loaded: IMAGE_ADAPTER is not true\n"
                )


class EndpointTests(unittest.TestCase):
    def test_workers_get_time_to_load_flux_before_runpod_stops_them(self):
        # Runpod's default is 420 s, and the decorator has no init timeout setting.
        init_timeout = handler.generate_image.spec.env["RUNPOD_INIT_TIMEOUT"]
        self.assertIsInstance(init_timeout, str)
        self.assertGreaterEqual(int(init_timeout), 600)

    def test_workers_attach_the_paper_cut_adapter(self):
        self.assertEqual(handler.generate_image.spec.env["IMAGE_ADAPTER"], "true")


if __name__ == "__main__":
    unittest.main()
