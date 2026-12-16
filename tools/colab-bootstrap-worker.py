#!/usr/bin/env python3
"""One-shot private stdio bridge for a controller-owned Colab runtime.

One JSON request is read from stdin and one JSON response is written to stdout.
Both contain secrets and must only be connected to a trusted local controller.
The worker never allocates or deletes a runtime and never writes secrets to disk.
"""
import contextlib
import importlib.util
import hashlib
import hmac
import json
import os
import re
import sys
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
MAX_REQUEST = 8 * 1024 * 1024


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST + 1)
        if len(raw) > MAX_REQUEST:
            raise ValueError("request too large")
        request = json.loads(raw)
        runtime = request["runtime"]
        credentials = request["credentials"]
        state = request.get("state", {})
        if (not isinstance(runtime, dict) or not isinstance(credentials, dict)
                or not isinstance(state, dict)):
            raise ValueError("invalid request")
        spec = importlib.util.spec_from_file_location("bootstrap", HERE / "colab-bootstrap-probe.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        args = SimpleNamespace(cells="2,4,6,8,10,12,14,16,18,20,25", timeout=900,
                               no_state=True, stub=False, fetch_images=False)
        workbook = request["workbook"]
        content = workbook["content"]
        if not isinstance(content, str) or len(content.encode("utf-8")) > 1024 * 1024:
            raise ValueError("workbook invalid")
        if not hmac.compare_digest(hashlib.sha256(content.encode("utf-8")).hexdigest(), workbook["sha256"]):
            raise ValueError("workbook digest mismatch")
        notebook = json.loads(content)
        cells = ["".join(cell["source"]) for cell in notebook["cells"]]
        # Interactive drive.mount() cannot run headlessly. Cache restoration is
        # performed through the Drive API before the model-selection cell.
        marker = "USE_DRIVE = True # @param {type:\"boolean\"}"
        if cells[4].count(marker) != 1:
            raise ValueError("notebook storage configuration changed")
        cells[4] = cells[4].replace(marker, "USE_DRIVE = False # automation: Drive API cache", 1)
        hooks = {"credentials": credentials, "state": state, "failure": "jupyter_unavailable"}
        if request.get("drive"):
            hooks["drive"] = request["drive"]
        if request.get("civitai"):
            hooks["civitai"] = request["civitai"]
        # Notebook output is untrusted and may contain secrets; do not log it.
        with open(os.devnull, "w", encoding="utf-8") as null:
            with contextlib.redirect_stdout(null), contextlib.redirect_stderr(null):
                code = module.bootstrap_runtime(args, cells, runtime["name"], runtime, hooks)
        if code != 0:
            raise RuntimeError("bootstrap failed")
        if not hooks.get("funnel"):
            hooks["failure"] = "funnel_missing"
            raise RuntimeError("bootstrap failed")
        if not hooks.get("state", {}).get("tailscaled.state"):
            hooks["failure"] = "tailnet_state_restore_failed"
            raise RuntimeError("bootstrap failed")
        response = {"ok": True, "funnel": hooks["funnel"], "state": hooks["state"], "kernelId": hooks["kernel_id"]}
        if "lora_installed" in hooks:
            response["loraInstalled"] = hooks["lora_installed"]
        if "lora_failed" in hooks:
            response["loraFailed"] = hooks["lora_failed"]
    except Exception:
        code = hooks.get("failure", "bootstrap_failed") if "hooks" in locals() else "bootstrap_failed"
        allowed = {"jupyter_unavailable", "kernel_create_failed", "kernel_connect_failed",
                   "kernel_preamble_failed", "credential_injection_failed", "tailnet_state_restore_failed",
                   "drive_cache_restore_failed", "civitai_cache_restore_failed", "notebook_cell_failed",
                   "drive_cache_metadata_invalid", "drive_cache_integrity_failed", "drive_cache_transfer_failed",
                   "drive_cache_metadata_network_failed", "drive_cache_download_network_failed",
                   "drive_cache_configuration_invalid", "drive_cache_cell_timeout",
                   "drive_cache_kernel_disconnected", "drive_cache_cell_error",
                   "comfyui_health_check_failed", "funnel_missing", "bootstrap_failed"}
        safe_drive_http_error = re.fullmatch(r"drive_cache_(?:metadata|download)_http_[45][0-9]{2}", code)
        response = {"ok": False, "error": code if code in allowed or safe_drive_http_error else "bootstrap_failed"}
    sys.stdout.write(json.dumps(response, separators=(",", ":")) + "\n")
    return 0 if response["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
