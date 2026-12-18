import ast
import json
import tempfile
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlparse


class FakeResponse:
    status_code = 200
    headers = {"Content-Type": "application/octet-stream"}
    def __enter__(self): return self
    def __exit__(self, *_): return False
    def raise_for_status(self): pass


class LoraDownloads(unittest.TestCase):
    def test_worker_installs_an_internal_placeholder_without_notebook_outputs(self):
        notebook = json.loads((Path(__file__).resolve().parents[1] / "Unified_MOSS_Anima_Colab_Studio_Tailscale_Final.ipynb").read_text(encoding="utf8"))
        self.assertFalse(any(cell.get("outputs") for cell in notebook["cells"]))
        source = next("".join(cell["source"]) for cell in notebook["cells"] if "INSTALL_ANIMA_ADAPTER and not ADAPTER.exists()" in "".join(cell.get("source", [])))
        self.assertIn("from safetensors.numpy import save_file", source)
        self.assertIn("MODELS/'loras'/'__lumiverse_internal_placeholder__.safetensors'", source)
        self.assertIn("np.zeros((1,), dtype=np.float32)", source)

    def test_civitai_hosts_receive_token_and_other_hosts_do_not(self):
        notebook = json.loads((Path(__file__).resolve().parents[1] / "Unified_MOSS_Anima_Colab_Studio_Tailscale_Final.ipynb").read_text(encoding="utf8"))
        source = next("".join(cell["source"]) for cell in notebook["cells"] if any("def _install_lora" in line for line in cell.get("source", [])))
        tree = ast.parse(source)
        funcs = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ("_prepare_url", "_install_lora")]
        calls = []
        class Requests:
            @staticmethod
            def get(url, **kwargs):
                calls.append((url, kwargs))
                return FakeResponse()
        with tempfile.TemporaryDirectory() as folder:
            ns = {"urlparse": urlparse, "parse_qs": parse_qs, "Path": Path, "LORA_DIR": Path(folder),
                  "requests": Requests, "_civitai_token": lambda: "private-token", "_redact": lambda url, token: url,
                  "_served_name": lambda response: "model.safetensors", "_fetch": lambda response, path: path.write_bytes(b"data"),
                  "_check_safetensors": lambda *_: None, "_mirror": lambda path: path}
            exec(compile(ast.Module(body=funcs, type_ignores=[]), "<notebook>", "exec"), ns)
            for url in ("https://civitai.red/api/download/models/123?fileId=45", "https://civitai.com/api/download/models/123", "https://example.com/model.safetensors", "https://civitai.com.attacker.invalid/model.safetensors"):
                ns["_install_lora"]("model.safetensors", url)
            self.assertEqual(calls[0][1]["headers"], {"Authorization": "Bearer private-token"})
            self.assertEqual(urlparse(calls[0][0]).hostname, "civitai.com")
            self.assertEqual(calls[1][1]["headers"], {"Authorization": "Bearer private-token"})
            self.assertEqual(calls[2][1]["headers"], {})
            self.assertEqual(calls[3][1]["headers"], {})
            self.assertTrue(all("private-token" not in url for url, _ in calls))
            with self.assertRaises(ValueError): ns["_prepare_url"]("http://civitai.red/api/download/models/123")


if __name__ == "__main__": unittest.main()
