# MOSS-Image inference implementation

Source: OpenMOSS-Team/MOSS-Image-SFT, `pipeline_moss_image.py` at commit
`f972bd4b4b9e3852133cc5da954d87bc32cd8fb9` (retrieved 2026-12-02).
Git blob: `60ceb4b6962a6b3d3c57e404b4d7d26fa4b49b07`, 25,060 bytes.
License: Apache-2.0; the full upstream license is in `MOSS_IMAGE_LICENSE`.
Upstream model/project: https://github.com/OpenMOSS/MOSS-Image

The original transformer, scheduler, text encoding, guidance and VAE decoding
math are retained. Local changes: read the configured negative-branch skip
layers when no call override is supplied; expose the Diffusers step callback
for Worker progress; remove the component downloader convenience method, since
the Worker adapter explicitly loads verified local components and disables
remote code. The upstream pipeline is imported only when MOSS is selected.

Review: no subprocesses, network calls, dynamic imports or pickle loading in
the inference loop. Component loading lives in `worker/inference/moss_image.py`
and uses local-only safetensors plus native Transformers classes.
