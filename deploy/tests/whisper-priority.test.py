"""Run the worker without loading a real speech model or changing this process's priority."""
import builtins
import contextlib
import io
import json
from pathlib import Path
import runpy
import sys
import types
import unittest
from unittest.mock import patch

WORKER = Path(__file__).resolve().parents[2] / "server/whisper_worker.py"


class PriorityTest(unittest.TestCase):
    def run_worker(self, denied=False):
        events = []
        original_import = builtins.__import__

        def setpriority(which, who, priority):
            events.append(("priority", which, who, priority))
            if denied:
                raise PermissionError("test: insufficient permissions")

        def model(*args, **kwargs):
            events.append("model")
            return object()

        def import_module(name, *args, **kwargs):
            if name in ("numpy", "faster_whisper"):
                events.append(name)
                return types.SimpleNamespace(WhisperModel=model)
            return original_import(name, *args, **kwargs)

        output, errors = io.StringIO(), io.StringIO()
        with patch("os.setpriority", setpriority), patch("builtins.__import__", import_module), \
             patch.object(sys, "argv", [str(WORKER), "/tmp/test-models", "small"]), \
             patch.object(sys, "stdin", io.StringIO()), contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            runpy.run_path(str(WORKER), run_name="__main__")
        return events, output.getvalue(), errors.getvalue()

    def test_priority_is_set_before_libraries_can_start_compute_threads(self):
        events, output, errors = self.run_worker()
        self.assertEqual(events[0], ("priority", 0, 0, -20))
        self.assertEqual(json.loads(output), {"ready": True})
        self.assertEqual(errors, "")

    def test_missing_system_permission_keeps_worker_ready_and_reports_fallback(self):
        events, output, errors = self.run_worker(denied=True)
        self.assertEqual(json.loads(output), {"ready": True})
        self.assertIn("model", events)
        self.assertIn("enable-whisper-priority.sh", errors)


if __name__ == "__main__":
    unittest.main()
