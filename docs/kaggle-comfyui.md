# Kaggle ComfyUI connection

The Kaggle path uses a dedicated gateway route so it does not replace the
existing Colab worker route.

## One-time setup

1. In Kaggle, use **File > Link to Colab** if you want the additional Kaggle
   GPU quota for an eligible Colab subscription.
2. Save your Kaggle notebook on Kaggle and note its slug (`username/notebook-slug`).
   In Remote GPU Manager, enter the slug, machine shape (for example
   `GPU_T4_X2`), and a Kaggle API token beginning with `KGAT`. The token is
   stored in the encrypted Lumiverse enclave.
3. In Lumiverse, create a separate ComfyUI connection named Kaggle. Set its
   API URL to `http://127.0.0.1:8189/kaggle` and leave its API key blank. Keep
   the Colab connection at the gateway root URL. Download and import a Kaggle
   workflow after its worker is running.

## Each Kaggle session

1. Click **Start Kaggle session**. The extension requests an interactive
   session with the saved GPU shape and internet enabled, then links to the
   notebook.
2. Select the model in the notebook and run **Run All**. The notebook installs
   the selected profile and starts ComfyUI. Kaggle's session API does not expose
   cell execution, so this bootstrap remains manual.
3. Copy the temporary worker URL into **Connect Kaggle**. The extension
   verifies it, stores it in the encrypted enclave, and updates the gateway's
   private Kaggle route. The Colab route and credentials are unchanged.
4. Use **Load installed LoRAs from Kaggle** if you want the extension starter
   LoRA in the exported graph. Download the Kaggle text-to-image or
   image-to-image workflow, import it into the Kaggle Lumiverse connection, and
   generate. The exporter inspects the Kaggle worker directly, not the Colab
   worker, and includes the twenty native LoRA Studio slots.
5. Click **Stop Kaggle session** when finished. This works when Kaggle returns
   an explicit session ID; if it does not, stop the runtime in Kaggle's Active
   Events panel instead, then click **Clear stale session state**. The
   extension never guesses an ID from an operation name.

The temporary worker URL contains a random path capability. Keep it private.
The gateway saves it in a mode-`0600` state file when a persistent gateway state
path is configured; otherwise opening the extension panel re-adopts the
encrypted saved URL. **Forget saved URL** removes it from both locations.

Kaggle session start/stop are API-driven; GPU eligibility and account quota are
still controlled by Kaggle. The session API can start and stop the Kaggle notebook, but it cannot run notebook cells or hand the worker URL back to the extension. Run All and the URL handoff remain manual steps.

## Model and generation controls

`experiments/kaggle-comfyui-smoke.ipynb` now uses the Colab workbook's model
registry and generation helpers. The extension's Kaggle workflow-download
buttons query the Kaggle gateway route explicitly, so the selected model's
node inventory is used rather than the Colab worker's inventory. It supports the Anima and MOSS profiles,
custom Civitai checkpoints staged through a private Kaggle Dataset, optional
SeedVR2/Anima reference-adapter assets, family-aware LoRA installation and
validation, and configurable prompt, dimensions, sampling, seed, and LoRA
settings. After selecting the profile and starting ComfyUI, Lumiverse's
worker-aware workflow download discovers the loaded model nodes and creates
the corresponding text-to-image or image-to-image workflow, including its
Lumiverse LoRA slots.

Kaggle has no Colab Drive mount or Colab upload picker. `/kaggle/working` is
session-local, so downloaded weights and LoRAs are not retained across fresh
sessions. For reusable weights, checkpoints, or LoRA files, attach a private
Kaggle Dataset; the notebook reuses exact matching model filenames under
`/kaggle/input`, and its file controls can point at LoRA or custom checkpoint
files there.
The Kaggle API session controls do not execute notebook cells, so a person must
still run the notebook bootstrap and copy the temporary worker URL into the
extension.
