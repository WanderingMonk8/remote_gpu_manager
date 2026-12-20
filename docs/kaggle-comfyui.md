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
   API URL to `http://127.0.0.1:8189/kaggle`, leave its API key blank, and
   import the notebook's `kaggle-lumiverse-smoke-api.json` workflow. Keep the
   Colab connection at the gateway root URL.

## Each Kaggle session

1. Click **Start Kaggle session**. The extension requests an interactive
   session with the saved GPU shape and internet enabled, then links to the
   notebook.
2. Run the notebook's worker bootstrap cells. Kaggle's documented session
   API creates an interactive runtime but does not expose an API to execute
   cells in that runtime, so worker bootstrap is still manual.
3. Copy the temporary worker URL into **Connect Kaggle**. The extension
   verifies it, stores it in the encrypted enclave, and updates the gateway's
   private Kaggle route. The Colab route and credentials are unchanged.
4. Select the Kaggle image-generation connection in Lumiverse and generate.
5. Click **Stop Kaggle session** when finished. This works when Kaggle returns
   an explicit session ID; if it does not, stop the runtime in Kaggle's Active
   Events panel instead, then click **Clear stale session state**. The
   extension never guesses an ID from an operation name.

The temporary worker URL contains a random path capability. Keep it private.
The gateway saves it in a mode-`0600` state file when a persistent gateway state
path is configured; otherwise opening the extension panel re-adopts the
encrypted saved URL. **Forget saved URL** removes it from both locations.

Kaggle session start/stop are API-driven; GPU eligibility and account quota are
still controlled by Kaggle. The current session API does not provide the
end-to-end worker bootstrap and URL handoff that the Colab automation has, so
those remain manual steps.
