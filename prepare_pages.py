#!/usr/bin/env python3
"""Copy this viewer and the chunked Redandblack 3DGS dataset from dist to docs.

Run from CMD: py prepare_pages.py
Use --clean-data to replace docs/data/redandblack-pages and remove legacy .ply/.spz files.
Use --frontend-only to keep an already-hosted dataset untouched.
No Git commands run automatically.
"""
import argparse
import json
import shutil
from pathlib import Path

from tools.package_source import package_source


REQUIRED_FRONTEND = ("index.html", "app.js", "sequence.js", "scenes.js", "style.css")
REQUIRED_RESOLUTIONS = ("res1", "res2", "res4", "res8")
GITHUB_WARN_BYTES = 50 * 1024 * 1024
GITHUB_MAX_BYTES = 100 * 1024 * 1024


def missing_dataset_files(source):
    dataset = Path(source) / "data" / "redandblack-pages"
    manifest_path = dataset / "manifest.json"
    if not manifest_path.is_file():
        return [manifest_path]

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"Invalid manifest.json ({manifest_path}): {error}") from error

    resolutions = manifest.get("resolutions")
    if not isinstance(resolutions, dict):
        raise ValueError(f"manifest.json is missing a valid 'resolutions' object: {manifest_path}")

    missing = []
    for res in REQUIRED_RESOLUTIONS:
        chunks = (resolutions.get(res) or {}).get("chunks") or []
        if not chunks:
            missing.append(dataset / res / "chunk_000.bin")
            continue
        for chunk in chunks:
            url = chunk.get("url")
            if not url:
                missing.append(dataset / res / "<missing-chunk-url>")
                continue
            chunk_path = dataset / Path(url)
            if not chunk_path.is_file() or chunk_path.stat().st_size == 0:
                missing.append(chunk_path)
    return missing


def check_chunk_sizes(source):
    dataset = Path(source) / "data" / "redandblack-pages"
    manifest = json.loads((dataset / "manifest.json").read_text(encoding="utf-8"))
    oversized = []
    warnings = []
    for res in REQUIRED_RESOLUTIONS:
        for chunk in (manifest.get("resolutions", {}).get(res) or {}).get("chunks") or []:
            chunk_path = dataset / Path(chunk["url"])
            if not chunk_path.is_file():
                continue
            size = chunk_path.stat().st_size
            size_mb = size / (1024 * 1024)
            if size >= GITHUB_MAX_BYTES:
                oversized.append(f"{chunk['url']} ({size_mb:.1f} MB)")
            elif size >= GITHUB_WARN_BYTES:
                warnings.append(f"{chunk['url']} ({size_mb:.1f} MB)")
    if oversized:
        raise ValueError(
            "Chunk(s) exceed GitHub's 100 MB file limit: "
            + ", ".join(oversized)
            + "\nReduce FRAMES_PER_CHUNK in pack_chunks.mjs (e.g. from 15 to 10) and rerun."
        )
    return warnings


def _ignore_redandblack_loose(directory, names):
    if "redandblack-pages" not in Path(directory).parts:
        return set()
    return {
        name
        for name in names
        if name.lower().endswith((".ply", ".spz")) or name.startswith("_tmp_")
    }


def copy_site(source, destination, frontend_only=False, clean_data=False):
    source, destination = Path(source).resolve(), Path(destination).resolve()
    if source == destination or source in destination.parents or destination in source.parents:
        raise ValueError("Source and destination must be separate sibling directories.")
    for name in REQUIRED_FRONTEND:
        if not (source / name).is_file():
            raise FileNotFoundError(f"Missing frontend file: {source / name}")

    warnings = []
    if not frontend_only:
        missing = missing_dataset_files(source)
        if missing:
            raise FileNotFoundError(
                f"Missing {len(missing)} chunked dataset file(s); first missing: {missing[0]}\n"
                "Run `node pack_chunks.mjs` to generate manifest.json and chunk_*.bin in "
                "dist/data/redandblack-pages first.\n"
                "Use --frontend-only only if you deliberately want to update code alone."
            )
        warnings = check_chunk_sizes(source)

    destination.mkdir(parents=True, exist_ok=True)
    if clean_data and not frontend_only:
        old_dataset = destination / "data" / "redandblack-pages"
        if old_dataset.exists():
            shutil.rmtree(old_dataset)

    for path in source.iterdir():
        if frontend_only and path.name == "data":
            continue
        target = destination / path.name
        if path.is_dir():
            ignore = _ignore_redandblack_loose if path.name == "data" else None
            shutil.copytree(path, target, dirs_exist_ok=True, ignore=ignore)
        else:
            shutil.copy2(path, target)

    (destination / ".nojekyll").touch()
    return warnings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frontend-only", action="store_true")
    parser.add_argument(
        "--clean-data",
        action="store_true",
        help="Remove existing docs/data/redandblack-pages before copying new chunks.",
    )
    args = parser.parse_args()
    project = Path(__file__).resolve().parent
    source, destination = project / "dist", project / "docs"
    try:
        package_source(project)
        warnings = copy_site(source, destination, args.frontend_only, args.clean_data)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Not prepared: {error}\n")

    print(f"Prepared: {destination}")
    for warn in warnings:
        print(f"Warning (>50 MB, still under GitHub 100 MB limit): {warn}")

    if not args.frontend_only and not args.clean_data:
        dest_dataset = destination / "data" / "redandblack-pages"
        legacy = list(dest_dataset.rglob("*.ply")) + list(dest_dataset.rglob("*.spz"))
        if legacy:
            print(
                f"Notice: Found {len(legacy)} legacy .ply/.spz file(s) still in {dest_dataset}. "
                "Run `py prepare_pages.py --clean-data` to remove them before pushing."
            )

    print("Next: git add docs && git commit && git push")


if __name__ == "__main__":
    main()