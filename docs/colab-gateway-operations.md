# Colab and local gateway operations

The Remote GPU Manager extension controls a Colab worker through the gateway
running beside Lumiverse. Read [Local Lumiverse deployment](./local-lumiverse-deployment.md)
for host setup. This document covers the remote GPU connection only.

## Components and trust boundaries

1. The extension backend uses Lumiverse's host CORS proxy to reach the local
   gateway, normally at `http://127.0.0.1:8189`.
2. The gateway requires its control bearer token for lifecycle routes. It uses
   the saved Google OAuth refresh token to call Colab and Drive APIs.
3. The gateway launches the bootstrap worker, connects to the allocated
   runtime's Jupyter API, and runs the selected cells from the bundled Colab
   workbook. The worker starts ComfyUI and an authenticated Tailscale Funnel.
4. After successful bootstrap, the gateway adopts the worker's HTTPS endpoint
   and injects tunnel Basic Auth when forwarding ComfyUI traffic.

These are separate health states: Colab allocation, Jupyter connection, and
ComfyUI reachability. A runtime can exist while bootstrap or worker health is
still failing. The extension and gateway must advertise compatible capabilities
before allocation starts.

## Credentials and privacy

- Keep the gateway control token, Google OAuth client secret and refresh token,
  Tailscale auth key, tunnel password, and Jupyter proxy tokens out of Git,
  logs, screenshots, issue reports, and chat.
- Keep the gateway token in the host's private service directory and save the
  same value in the extension's encrypted enclave. Google and tunnel credentials
  belong in the extension's encrypted enclave; do not put them in Lumiverse's
  public-facing connection profile.
- The Drive Picker uses a web client, browser API key, and project number. The
  Colab runtime uses the Google OAuth client. Select existing cache files
  through Picker when using the `drive.file` scope; do not broaden permissions
  merely to avoid selecting files.
- Share only minimal, redacted diagnostics. Runtime IDs, hostnames, file IDs,
  filenames, account identifiers, timestamps, prompts, and status bodies can be
  sensitive.

## Reconnect Google

Use **Reconnect Google** under **Automation credentials** when the saved refresh
token has expired or been revoked. Register the exact redirect URI shown by the
extension on the Google web OAuth client, then complete the sign-in with the
intended Google account. The extension validates the grant and performs a
read-only Colab API check before replacing its saved credentials. The web OAuth
client and Colab OAuth client must belong to the intended project. The web
client secret is stored in the encrypted enclave after successful
authorization; later reconnects can leave the secret field blank.

## Start, inspect, and stop

- **Start Colab** runs workbook and cache preflight, allocates a runtime, and
  bootstraps ComfyUI and the tunnel. The extension polls the gateway for the
  background result. A provider request can remain ambiguous after a network
  interruption; check runtime status before trying another start.
- **Check runtime** reports provider state, worker reachability, Jupyter state,
  job queue, and last runtime observations. **Check worker** separately probes
  ComfyUI `/system_stats` through the gateway.
- A `502` while `GATEWAY_UPSTREAM` is still `http://127.0.0.1:9` means no worker
  endpoint has been attached. It is an offline placeholder, not evidence that
  the gateway process is down. A `502` after bootstrap can mean the tunnel is
  offline, still propagating DNS, or unreachable from the host.
- **Stop Colab** avoids deleting a runtime when queue state is active or
  uncertain. Use **Force stop** only when you intend to stop it despite that
  uncertainty, then verify the provider confirms deletion.
- **Recover allocation** is for an interrupted create after checking that the
  previous managed runtime is no longer present. The gateway checks its
  persistent intent record and provider state; a missing list entry alone is
  not enough to prove a delayed create has failed.
- Stop the runtime when finished. GPU availability and usage depend on the
  account's Colab plan.

## Cache and workflow behavior

Selected Drive cache files are checked before allocation and verified during
restore. Any other required files may be downloaded into temporary Colab
storage by the workbook; they are not automatically uploaded to Drive. Model
preferences apply on the next worker start, while Lumiverse's generation
workflow is configured separately. Use the extension's worker workflow
download to create a starter workflow from the active worker's installed model.
Choose the image-to-image download to include a `LoadImage` reference input,
resize it to the selected dimensions, and encode it with the model's VAE. In
Lumiverse's workflow setup, map **Initial / Reference image** to `LoadImage`
`image`, and map width and height to `ImageScale`. The regular download remains
text-to-image.

SeedVR2 cache selection and upscale level are startup/workflow settings. Check
the saved advanced settings before starting a new runtime; changes do not alter
an already running worker. The startup URL setting downloads extension files
but does not activate those files in ComfyUI.

## Upgrade and troubleshoot

Deploy the extension and gateway from the same project revision. Build the host
gateway with `bun run build:gateway`, replace the host's `dist-host/gateway.mjs`,
and restart its service. Keep the private runtime intent directory persistent
across restarts. After upgrading, check runtime and worker health from the
Lumiverse extension panel before starting a new session.

If the gateway cannot be reached, verify the host process and the extension's
Gateway URL. If the gateway responds but the worker does not, check Colab state,
bootstrap status, tunnel credentials, and the current worker endpoint. Do not
start a second runtime just to inspect a failure; first check whether the
previous allocation remains active or uncertain.

## Source references

- `src/automation.ts`, `src/backend.ts`, and `src/frontend.ts`: extension
  controls, saved state, and status reporting.
- `host-gateway/gateway.ts`: local gateway, Colab lifecycle, Drive checks, and
  authenticated ComfyUI proxy.
- `tools/colab-bootstrap-worker.py`, `tools/drive-cache.py`, and the committed
  Colab workbook: runtime bootstrap and model-cache restoration.
- `docs/lifecycle-api.md`: lifecycle routes and gateway configuration.
