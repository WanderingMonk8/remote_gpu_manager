# Remote GPU gateway with local Lumiverse

This guide sets up the Remote GPU Manager alongside Lumiverse running on an
Android phone or another locally hosted machine. The Colab runtime is the
remote GPU worker; Lumiverse and the gateway stay on the local host.

## Connection layout

```text
Lumiverse Remote GPU Manager extension
        | local host CORS proxy
        v
http://127.0.0.1:8189  Remote GPU gateway
        | authenticated HTTPS tunnel
        v
Colab ComfyUI worker
```

The gateway binds to loopback on the Lumiverse host. A browser may reach
Lumiverse through Tailscale or another private network, but the gateway port
must not be exposed publicly or on the LAN. Because the extension backend runs
with Lumiverse, the default `127.0.0.1` URL still resolves to the phone/server,
not to the browser device.

## Install the gateway on the Lumiverse host

1. Install Bun and Python 3 on the host. On Android, run the gateway from the
   Lumiverse host's Termux environment. On another local installation, use the
   same machine or container environment that runs Lumiverse.
2. From this repository, run `bun install` and `bun run build:gateway`. Keep
   `dist-host/gateway.mjs`, `tools/colab-bootstrap-worker.py`, and the final
   Colab workbook together in the host's application directory.
3. Create a Python virtual environment for the bootstrap worker and install
   `websocket-client` into it.
4. Create a private data directory for the gateway token, logs, and runtime
   intent file. Restrict it to the Lumiverse service account (for example,
   directory mode `700`, files mode `600`). Persist this directory across
   gateway and Lumiverse restarts.
5. Configure the environment below and run the gateway under the host's normal
   service manager (such as Termux:Boot or systemd). Start it with Lumiverse and
   restart it after replacing the gateway build.

| Variable | Value or purpose |
|---|---|
| `GATEWAY_PORT` | `8189` |
| `GATEWAY_UPSTREAM` | `http://127.0.0.1:9` while no worker is attached. This is a deliberate offline placeholder, not a ComfyUI address. A successful Colab bootstrap sets the live worker endpoint in the gateway. |
| `GATEWAY_CONTROL_TOKEN` | A randomly generated, private token. Save the same value in the extension's Automation credentials. Never log or commit it. |
| `GATEWAY_LIFECYCLE` | `1` to enable Colab start, status, recovery, and stop controls. |
| `GATEWAY_BOOTSTRAP` | `1` to enable the extension-managed worker bootstrap. |
| `GATEWAY_BOOTSTRAP_PYTHON` | Absolute path to the Python virtual environment's interpreter. |
| `GATEWAY_BOOTSTRAP_SCRIPT` | Absolute path to `tools/colab-bootstrap-worker.py`. |
| `RUNTIME_INTENT_FILE` | Absolute path under the persistent private data directory. It records allocation ownership for safe recovery. |

Set paths for the selected host; do not copy a path from another user's device.
Do not put credentials in the service command line, repository, or logs.

For a Termux host, generate the gateway token directly into the private file
without printing it, then load it into the gateway process environment from the
startup script:

```sh
umask 077
mkdir -p "$HOME/lumiverse-services/private" "$HOME/lumiverse-services/logs"
python -c 'import secrets; print(secrets.token_urlsafe(32))' \
  > "$HOME/lumiverse-services/private/gateway-token.tmp"
if [ ! -s "$HOME/lumiverse-services/private/gateway-token" ]; then
  mv "$HOME/lumiverse-services/private/gateway-token.tmp" \
    "$HOME/lumiverse-services/private/gateway-token"
else
  rm "$HOME/lumiverse-services/private/gateway-token.tmp"
fi
chmod 600 "$HOME/lumiverse-services/private/gateway-token"
```

The startup script should set the table's environment variables, read the token
file without echoing it, start `bun "$HOME/lumiverse-services/dist-host/gateway.mjs"`,
and redirect logs to the private logs directory. Use Termux:Boot to launch that
script after a phone restart. For another host, use its service manager and
secret-file mechanism; keep the same loopback binding and persistent intent
directory.

### Termux: start Lumiverse and the gateway on boot

Keep the Termux Lumiverse checkout at `$HOME/Lumiverse` and host-side service
files under `$HOME/lumiverse-services`. The launchers should have separate
responsibilities:

- `start-gateway.sh` loads private settings and starts the gateway on
  `127.0.0.1:8189`, redirecting output to a private log.
- `start-tsnet.sh` starts the Tailscale HTTPS proxy for remote browser access.
- `start-lumiverse.sh` checks `http://127.0.0.1:7860/` and starts
  `$HOME/Lumiverse/start.sh` only when Lumiverse is not already responding.
- `~/.termux/boot/00-lumiverse-services` acquires a Termux wake lock, starts
  the gateway and Tailscale proxy, then runs `start-lumiverse.sh` in the
  foreground so Android does not treat it as a short-lived boot task.

Make the launchers executable and ensure the Termux:Boot app has been opened at
least once. Exempt Termux, Termux:Boot, and Tailscale from Android battery
optimization if the device otherwise suspends them. After a reboot, verify the
Lumiverse page on port `7860`, use the extension's **Check worker** against
`http://127.0.0.1:8189`, and verify the Tailscale HTTPS URL from a second
tailnet device. Keep private service state and logs out of this repository.

## Connect Lumiverse

1. Install and enable the Remote GPU Manager extension in Lumiverse.
2. In its Remote GPU Manager panel, set **Gateway URL** to
   `http://127.0.0.1:8189` and choose **Check worker**. On phone-based
   Lumiverse, keep this URL even when opening Lumiverse through its Tailscale
   hostname.
3. In Lumiverse's ComfyUI connection settings, use the same loopback gateway
   URL as the ComfyUI base URL. Leave upstream authentication out of the
   Lumiverse profile; the gateway supplies the worker's tunnel credentials.
4. In **Automation credentials**, save the gateway control token, Google Colab
   OAuth credentials, Tailscale auth key, and the tunnel's Basic Auth username
   and password. These are stored in the user's encrypted extension enclave.
   For the Google Drive Picker, also configure its web OAuth client ID, API
   key, and Cloud project number. Authorize the exact browser origins used to
   open Lumiverse (for example, the local HTTPS Tailscale origin) in Google
   Cloud; do not include URL paths in an origin.
5. Use **Check worker**. When no Colab worker is running, an unreachable worker
   is expected while the gateway itself may still be healthy.

## Start and stop a GPU session

- **Start Colab** allocates a runtime, bootstraps ComfyUI and the tunnel, and
  updates the gateway's upstream endpoint. Wait for the extension to report
  that the worker is healthy before generating.
- **Check runtime** reports allocation, Jupyter, worker, and job state.
- **Stop Colab** shuts down an idle worker. **Force stop** is for a confirmed
  need to stop despite uncertain or active work.
- After an interrupted start, check runtime status before retrying. Use
  **Recover allocation** only when the previous allocation is confirmed gone.
- Stop the runtime when finished to release the Colab session and its compute
  allowance.

## Diagnose connectivity

| Extension result | Meaning and next check |
|---|---|
| Gateway unreachable | Confirm the gateway process is running on the Lumiverse host, listening on `127.0.0.1:8189`, and that the extension URL is correct. |
| Gateway healthy, worker unreachable | The worker may be offline, still bootstrapping, or have a stale tunnel endpoint. Check runtime status and wait for bootstrap before retrying. |
| HTTP 401 from worker | Check that the saved tunnel Basic Auth username and password match the worker configuration. |
| HTTP 502 or DNS failure | Check that the Colab worker is running and allow a newly created tunnel hostname time to resolve. |
| Start reports an older gateway capability | Rebuild and restart the gateway from the same project revision as the installed extension. |
| Google Drive Picker opens as a blank panel | Check the Lumiverse page's Content Security Policy. If it restricts frames, allow `https://docs.google.com` and `https://drive.google.com` in both `frame-src` and `child-src`, while retaining the existing policy. Rebuild the frontend and hard-refresh the browser; do not disable CSP or use a broad wildcard. |

The gateway's startup message showing `127.0.0.1:9` only means that no worker
has been attached yet; it does not mean the local gateway failed to start.

## Upgrade and maintain

Update the extension and host gateway from the same development revision. Build
the gateway with `bun run build:gateway`, replace `dist-host/gateway.mjs`, then
restart the gateway service. Verify **Check worker** and **Check runtime** in
Lumiverse. Keep the runtime intent file and private service directory when
upgrading; deleting them can make an interrupted Colab allocation harder to
recover safely.

For endpoint, lifecycle, and allocation details, see
[Colab gateway operations](./colab-gateway-operations.md) and the
[lifecycle API reference](./lifecycle-api.md).
