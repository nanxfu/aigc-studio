#!/usr/bin/env python3
"""Measure a local image and, when published, its actual compressed linux/amd64 registry layers."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile
import urllib.request


ACCEPT = ",".join(("application/vnd.oci.image.index.v1+json",
                   "application/vnd.docker.distribution.manifest.list.v2+json",
                   "application/vnd.oci.image.manifest.v1+json",
                   "application/vnd.docker.distribution.manifest.v2+json"))


def get(url, headers=None):
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=60) as response:
        return json.load(response), response.headers.get("Docker-Content-Digest")


def measure_uncompressed(image):
    """Docker's containerd store reports compressed bytes in image inspect Size.

    Export a never-started container as a plain tar stream instead. This measures
    the flattened rootfs including tar headers, independently of storage backend.
    """
    container = subprocess.check_output(["docker", "create", "--entrypoint", "/bin/true", image], text=True).strip()
    try:
        with tempfile.TemporaryFile() as errors:
            process = subprocess.Popen(["docker", "export", container], stdout=subprocess.PIPE, stderr=errors)
            assert process.stdout is not None
            count = 0
            while chunk := process.stdout.read(16 * 1024 * 1024):
                count += len(chunk)
            process.stdout.close()
            if process.wait() != 0:
                errors.seek(0)
                raise RuntimeError("docker export failed: " + errors.read().decode(errors="replace"))
            if not count:
                raise RuntimeError("docker export returned an empty root filesystem")
            return count
    finally:
        subprocess.run(["docker", "rm", container], check=True, stdout=subprocess.DEVNULL)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("image")
    parser.add_argument("--published", action="store_true")
    parser.add_argument("--output", required=True)
    parser.add_argument("--baseline-compressed-bytes", type=int, default=7930971029)
    parser.add_argument("--max-ratio", type=float, default=0.8)
    parser.add_argument("--max-uncompressed-bytes", type=int, default=14_000_000_000)
    options = parser.parse_args()
    local = json.loads(subprocess.check_output(["docker", "image", "inspect", options.image], text=True))[0]
    result = {"image": options.image, "dockerInspectSizeBytes": local["Size"],
              "uncompressedBytes": measure_uncompressed(options.image),
              "uncompressedMethod": "docker export: uncompressed flattened rootfs tar, including tar headers",
              "baselineCompressedBytes": options.baseline_compressed_bytes,
              "maxCompressedRatio": options.max_ratio, "maxUncompressedBytes": options.max_uncompressed_bytes}
    if options.published:
        assert options.image.startswith("ghcr.io/"), "size audit expects a GHCR image"
        image_path = options.image.removeprefix("ghcr.io/")
        repository, reference = image_path.split("@", 1) if "@" in image_path else image_path.rsplit(":", 1)
        auth, _ = get(f"https://ghcr.io/token?service=ghcr.io&scope=repository:{repository}:pull")
        headers = {"Authorization": f"Bearer {auth['token']}", "Accept": ACCEPT}
        root = f"https://ghcr.io/v2/{repository}"
        manifest, digest = get(f"{root}/manifests/{reference}", headers)
        if "manifests" in manifest:
            platform = next(item for item in manifest["manifests"]
                            if item.get("platform", {}).get("os") == "linux"
                            and item.get("platform", {}).get("architecture") == "amd64")
            manifest, digest = get(f"{root}/manifests/{platform['digest']}", headers)
        config, _ = get(f"{root}/blobs/{manifest['config']['digest']}", headers)
        history = iter(entry for entry in config["history"] if not entry.get("empty_layer"))
        result.update(digest=digest, immutableImage=f"ghcr.io/{repository}@{digest}",
                      compressedBytes=sum(layer["size"] for layer in manifest["layers"]),
                      layers=[dict(layer, command=next(history)["created_by"]) for layer in manifest["layers"]])
        result["savedCompressedBytes"] = options.baseline_compressed_bytes - result["compressedBytes"]
        result["compressedRatio"] = result["compressedBytes"] / options.baseline_compressed_bytes
    failures = []
    if result["uncompressedBytes"] > options.max_uncompressed_bytes:
        failures.append("uncompressed image exceeds the independent 3D size budget")
    if options.published and result["compressedRatio"] > options.max_ratio:
        failures.append("compressed image did not shrink by at least 20% versus the accepted baseline")
    result["sizeGate"] = "fail" if failures else ("pass" if options.published else "uncompressed-only")
    result["failures"] = failures
    Path(options.output).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "layers"}))
    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
