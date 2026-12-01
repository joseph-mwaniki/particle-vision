"""
GPU Worker HTTP handler.

Serves as both a local development server and the RunPod serverless entry point.
Accepts training requests from the backend and reports progress via callbacks.
"""

import json
import logging
import re
import shutil
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
from urllib import request as urllib_request

from config import HOST, PORT, USE_MOCK, WORK_DIR, validate_pipeline_environment
from pipeline.frame_selection.progress import ProgressThrottler
from train import run_pipeline

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    stream=sys.stdout,
    force=True,
)
logger = logging.getLogger(__name__)

_TERMINAL_STATUSES = frozenset({"FAILED", "COMPLETED"})
_VALID_MATCHERS = frozenset({"auto", "exhaustive", "sequential"})


def send_callback(callback_url: str, payload: dict) -> None:
    """POST status update to the backend callback endpoint."""
    data = json.dumps(payload).encode("utf-8")
    req = urllib_request.Request(
        callback_url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib_request.urlopen(req, timeout=10) as resp:
            logger.info("Callback sent: %s → %d", payload.get("status"), resp.status)
    except Exception as e:
        logger.error("Callback failed: %s", e)


def process_job(
    job_id: str,
    source_files: list[dict[str, str]],
    output_uploads: dict[str, dict[str, str]],
    callback_url: str,
    matcher: str = "auto",
) -> None:
    """Run training pipeline in a background thread."""

    throttler = ProgressThrottler(min_interval=2.0, min_pct_delta=1.0)
    last_status: dict[str, str | None] = {"value": None}

    def on_status(
        status: str,
        log_msg: str,
        progress: int,
        **kwargs: Any,
    ) -> None:
        status_changed = status != last_status["value"]
        force = (
            status in _TERMINAL_STATUSES
            or status_changed
            or bool(kwargs.get("error"))
            or bool(kwargs.get("splat_key"))
            or bool(kwargs.get("collision_key"))
            or progress >= 100
        )
        if not throttler.should_emit(float(progress), force=force):
            return

        last_status["value"] = status
        payload: dict[str, Any] = {
            "job_id": job_id,
            "status": status,
            "progress": progress,
            "log": log_msg,
        }
        if kwargs.get("splat_key"):
            payload["splat_key"] = kwargs["splat_key"]
        if kwargs.get("collision_key"):
            payload["collision_key"] = kwargs["collision_key"]
        if kwargs.get("error"):
            payload["error"] = kwargs["error"]
        if kwargs.get("frame_stats"):
            payload["frame_stats"] = kwargs["frame_stats"]
        send_callback(callback_url, payload)


    try:
        if not USE_MOCK:
            from config import require_pipeline_environment

            require_pipeline_environment()

        run_pipeline(
            job_id,
            source_files,
            output_uploads,
            on_status,
            use_mock=USE_MOCK,
            matcher=matcher,
        )
    except Exception as exc:
        tb = traceback.format_exc()
        logger.error("Pipeline failed for job %s: %s\n%s", job_id, exc, tb)
        on_status(
            "FAILED",
            f"[{type(exc).__name__}] {exc}",
            0,
            error=str(exc),
        )
    # finally:
    #     shutil.rmtree(WORK_DIR / "jobs" / job_id, ignore_errors=True)


def runpod_handler(event: dict) -> dict:
    """
    RunPod serverless handler entry point.

    Expected input:
      {
        "job_id": "job_abc123",
        "source_files": [{"download_url": "https://signed-object-url", "original_name": "images.zip"}],
        "output_uploads": {
            "splat": {"key": "splats/job_abc123/scene.splat", "url": "https://signed-put-url"},
            "collision": {"key": "splats/job_abc123/collision.glb", "url": "https://signed-put-url"}
        },
        "callback_url": "https://api.example.com/internal/worker/callback"
      }
    """
    job_id = event.get("job_id")
    source_files = event.get("source_files")
    output_uploads = event.get("output_uploads")
    callback_url = event.get("callback_url")
    matcher = event.get("matcher", "auto")

    if not isinstance(job_id, str) or not re.fullmatch(r"job_[a-z0-9]+", job_id):
        return {"status": "rejected", "error": "job_id format is invalid"}
    if not isinstance(matcher, str) or matcher.lower() not in _VALID_MATCHERS:
        return {
            "status": "rejected",
            "error": f"matcher must be one of {sorted(_VALID_MATCHERS)}",
        }
    matcher = matcher.lower()
    env_checks = validate_pipeline_environment()
    logger.info(
        "Job %s env: %s",
        job_id,
        {key: ok for key, (ok, _msg) in env_checks.items()},
    )
    if not env_checks["gsplat_cuda"][0]:
        logger.error("Job %s rejected: %s", job_id, env_checks["gsplat_cuda"][1])
        return {
            "status": "rejected",
            "error": f"gsplat CUDA backend unavailable: {env_checks['gsplat_cuda'][1]}",
        }
    if not isinstance(source_files, list) or not source_files or not isinstance(output_uploads, dict) or not isinstance(callback_url, str) or not callback_url:
        return {"status": "rejected", "error": "Missing required fields: job_id, source_files, output_uploads, callback_url"}
    if any(not isinstance(item, dict) or not isinstance(item.get("download_url"), str) or not item.get("download_url") or not isinstance(item.get("original_name"), str) or not item.get("original_name") for item in source_files):
        return {"status": "rejected", "error": "Every source file needs a download_url and original_name"}
    if any(not isinstance(output_uploads.get(name), dict) or not output_uploads[name].get("url") or not output_uploads[name].get("key") for name in ("splat", "collision")):
        return {"status": "rejected", "error": "Signed splat and collision upload URLs are required"}

    thread = threading.Thread(
        target=process_job,
        args=(job_id, source_files, output_uploads, callback_url, matcher),
        daemon=True,
    )
    thread.start()

    return {
        "job_id": job_id,
        "status": "accepted",
        "message": "Job accepted by GPU worker",
        "matcher": matcher,
    }


class WorkerHTTPHandler(BaseHTTPRequestHandler):
    """HTTP handler for local development."""

    def log_message(self, format: str, *args: Any) -> None:
        logger.info("%s - %s", self.address_string(), format % args)

    def _send_json(self, status_code: int, data: dict) -> None:
        body = json.dumps(data).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/health":
            checks = validate_pipeline_environment()
            self._send_json(
                200,
                {
                    "status": "ok",
                    "service": "gpu-worker",
                    "use_mock": USE_MOCK,
                    "pipeline": {name: ok for name, (ok, _msg) in checks.items()},
                },
            )
        else:
            self._send_json(404, {"error": "Not found"})

    def do_POST(self) -> None:
        if self.path != "/run":
            self._send_json(404, {"error": "Not found"})
            return

        content_length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(content_length)

        try:
            event = json.loads(body)
        except json.JSONDecodeError:
            self._send_json(400, {"error": "Invalid JSON body"})
            return

        result = runpod_handler(event)
        status_code = 202 if result.get("status") == "accepted" else 400
        self._send_json(status_code, result)


def main() -> None:
    mode = "mock" if USE_MOCK else "real (gsplat)"
    checks = validate_pipeline_environment()
    logger.info("Environment report at startup:")
    for name, (ok, msg) in checks.items():
        logger.info("  %-14s %s  %s", name, "OK  " if ok else "FAIL", msg)
    try:
        from config import require_pipeline_environment

        require_pipeline_environment()
        logger.info("Pipeline environment: READY (real pipeline will run on GPU)")
    except RuntimeError as exc:
        logger.error("Pipeline environment: NOT READY — real jobs will fail fast. %s", exc)

    server = HTTPServer((HOST, PORT), WorkerHTTPHandler)
    logger.info("GPU worker listening on http://%s:%d [%s mode]", HOST, PORT, mode)
    logger.info("  GET  /health")
    logger.info("  POST /run")
    server.serve_forever()


if __name__ == "__main__":
    main()
