"""COLMAP reconstruction stage."""

import logging
import os
import shutil
from pathlib import Path
from typing import Callable, Optional

from config import (
    COLMAP_EXHAUSTIVE_MAX_FRAMES,
    COLMAP_FEATURE_TYPE,
    COLMAP_MATCHER,
    COLMAP_MATCHER_TYPE,
    COLMAP_QUALITY,
    COLMAP_SEQUENTIAL_OVERLAP,
    COLMAP_SEQUENTIAL_QUADRATIC_OVERLAP,
    COLMAP_USE_GPU,
    find_colmap_binary,
)
from .colmap_stats import inspect_sparse_model
from .frame_selection.image_io import validate_image_directory
from .utils import ensure_dir, extract_images_zip, run_command

logger = logging.getLogger(__name__)

LogFn = Callable[[str], None]
ProgressFn = Callable[[str, int, str], None]

# COLMAP quality presets (camera model + feature settings)
_QUALITY_PRESETS = {
    "low": {"max_image_size": 1600, "max_num_features": 4096},
    "medium": {"max_image_size": 2048, "max_num_features": 4096},
    "high": {"max_image_size": 3200, "max_num_features": 4096},
}


def _colmap_quality() -> dict:
    return _QUALITY_PRESETS.get(COLMAP_QUALITY, _QUALITY_PRESETS["medium"])


def _matcher_command(colmap_bin: str, database_path: Path, matcher: str) -> list[str]:
    matcher = matcher.lower()
    if matcher == "exhaustive":
        return [
            colmap_bin,
            "exhaustive_matcher",
            "--database_path", str(database_path),
            "--FeatureMatching.type", COLMAP_MATCHER_TYPE,
            "--FeatureMatching.use_gpu", str(COLMAP_USE_GPU),
        ]
    if matcher == "sequential":
        return [
            colmap_bin,
            "sequential_matcher",
            "--database_path", str(database_path),
            "--FeatureMatching.type", COLMAP_MATCHER_TYPE,
            "--SequentialMatching.overlap", str(COLMAP_SEQUENTIAL_OVERLAP),
            "--SequentialMatching.quadratic_overlap", str(COLMAP_SEQUENTIAL_QUADRATIC_OVERLAP),
            "--SequentialMatching.loop_detection", "0",
            "--FeatureMatching.use_gpu", str(COLMAP_USE_GPU),
        ]
    if matcher == "vocab_tree":
        raise RuntimeError("vocab_tree requires a tree file and is not configured.")
    raise RuntimeError(f"Unsupported COLMAP matcher: {matcher}")


def _wrap_xvfb_if_needed(cmd: list[str]) -> list[str]:
    """Wrap command with xvfb-run if in headless environment and xvfb-run is available."""
    if COLMAP_USE_GPU == "1" and "DISPLAY" not in os.environ:
        xvfb = shutil.which("xvfb-run")
        if xvfb:
            return [xvfb, "-a", *cmd]
    return cmd


def run_colmap(
    images_dir: Path,
    output_dir: Path,
    zip_path: Optional[Path] = None,
    on_log: Optional[LogFn] = None,
    on_progress: Optional[ProgressFn] = None,
    matcher_override: Optional[str] = None,
) -> Path:
    """
    Run COLMAP structure-from-motion on uploaded images.

        Pipeline:
            images/ → feature_extractor → exhaustive_matcher → mapper → sparse/0/

    Returns path to COLMAP dataset root (contains images/ + sparse/0/).
    """
    colmap_bin = find_colmap_binary()
    if not colmap_bin:
        raise RuntimeError("COLMAP binary not found. Install COLMAP and ensure it is on PATH.")

    work_dir = ensure_dir(output_dir)
    database_path = work_dir / "database.db"
    sparse_dir = ensure_dir(work_dir / "sparse")

    if zip_path and zip_path.is_file():
        source_images = extract_images_zip(zip_path, work_dir, on_log=on_log)
    else:
        source_images = Path(images_dir)
        if not source_images.is_dir():
            raise RuntimeError(f"Images directory not found: {source_images}")

    # gsplat Parser expects data_dir/images and data_dir/sparse/0.
    # When frame selection already wrote into work_dir/images, reuse it in place.
    dataset_images = ensure_dir(work_dir / "images")
    if source_images.resolve() != dataset_images.resolve():
        if dataset_images.exists():
            shutil.rmtree(dataset_images)
        dataset_images.mkdir(parents=True, exist_ok=True)
        image_extensions = {".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff"}
        copied = 0
        for path in sorted(source_images.rglob("*")):
            if not path.is_file() or path.suffix.lower() not in image_extensions:
                continue
            destination = dataset_images / path.name
            if destination.exists():
                destination = dataset_images / f"{path.stem}_{copied:06d}{path.suffix.lower()}"
            shutil.copy2(path, destination)
            copied += 1
        if copied == 0:
            raise RuntimeError(f"No selected images found for COLMAP in {source_images}")
        if on_log:
            on_log(f"Copied {copied} selected frames into COLMAP image directory")
    else:
        if on_log:
            on_log(f"Using pre-validated COLMAP images directory in place: {dataset_images.resolve()}")

    validation = validate_image_directory(dataset_images)
    input_count = int(validation["valid_count"])
    if input_count == 0:
        raise RuntimeError(
            f"COLMAP input directory has no valid images: {dataset_images.resolve()}"
        )
    if validation["invalid"]:
        raise RuntimeError(
            f"COLMAP input contains {len(validation['invalid'])} invalid image(s): "
            f"{validation['invalid'][:5]}"
        )

    automatic_exhaustive = (
        matcher_override is None and input_count <= COLMAP_EXHAUSTIVE_MAX_FRAMES
    )
    if matcher_override is not None:
        matcher = matcher_override.lower()
        message = (
            f"[COLMAP:init] Using owner-selected matcher: {matcher} "
            f"(input_frames={input_count})"
        )
        logger.info(message)
        if on_log:
            on_log(message)
    elif automatic_exhaustive:
        matcher = "exhaustive"
        message = (
            f"[COLMAP:init] Using exhaustive matching because input_frames={input_count} "
            f"is at or below COLMAP_EXHAUSTIVE_MAX_FRAMES={COLMAP_EXHAUSTIVE_MAX_FRAMES}"
        )
        logger.info(message)
        if on_log:
            on_log(message)
    else:
        matcher = COLMAP_MATCHER.lower()
    logger.info(
        "[COLMAP:init] Using matcher: %s (input_frames=%d)", matcher, input_count
    )

    abs_images = str(dataset_images.resolve())
    logger.info(
        "[COLMAP:init] Consuming %d validated images from %s",
        input_count, abs_images,
    )
    if on_log:
        on_log(f"[COLMAP:init] image_path={abs_images} valid_images={input_count}")

    preset = _colmap_quality()

    def report(substage: str, progress: int, message: str) -> None:
        logger.info("[COLMAP:%s] %s", substage, message)
        if on_log:
            on_log(f"[COLMAP:{substage}] {message}")
        if on_progress:
            on_progress(substage, progress, message)

    report("extract_features", 12, f"Running feature extraction (GPU={COLMAP_USE_GPU})")
    try:
        run_command(
            _wrap_xvfb_if_needed([
                colmap_bin,
                "feature_extractor",
                "--database_path",
                str(database_path),
                "--image_path",
                abs_images,
                "--ImageReader.single_camera",
                "1",
                "--FeatureExtraction.type",
                COLMAP_FEATURE_TYPE,
                "--FeatureExtraction.max_image_size",
                str(preset["max_image_size"]),
                "--AlikedExtraction.max_num_features",
                str(preset["max_num_features"]),
                "--FeatureExtraction.use_gpu",
                str(COLMAP_USE_GPU),
            ]),
            on_log=on_log,
        )
    except Exception as exc:
        if COLMAP_USE_GPU == "1":
            logger.warning("GPU feature extraction failed (%s). Falling back to CPU extraction.", exc)
            if on_log:
                on_log(f"Warning: GPU extraction failed ({exc}). Retrying on CPU...")
            run_command(
                [
                    colmap_bin,
                    "feature_extractor",
                    "--database_path",
                    str(database_path),
                    "--image_path",
                    abs_images,
                    "--ImageReader.single_camera",
                    "1",
                    "--FeatureExtraction.max_image_size",
                    str(preset["max_image_size"]),
                    "--FeatureExtraction.type",
                    COLMAP_FEATURE_TYPE,
                    "--AlikedExtraction.max_num_features",
                    str(preset["max_num_features"]),
                    "--FeatureExtraction.use_gpu",
                    "0",
                ],
                on_log=on_log,
            )
        else:
            raise

    report("match_features", 20, f"Running {matcher} feature matching (GPU={COLMAP_USE_GPU})")
    try:
        run_command(
            _wrap_xvfb_if_needed(_matcher_command(colmap_bin, database_path, matcher)),
            on_log=on_log,
        )
    except Exception as exc:
        if COLMAP_USE_GPU == "1":
            logger.warning("GPU feature matching failed (%s). Falling back to CPU matching.", exc)
            if on_log:
                on_log(f"Warning: GPU matching failed ({exc}). Retrying on CPU...")
            cpu_cmd = _matcher_command(colmap_bin, database_path, matcher)
            cpu_cmd[cpu_cmd.index("--FeatureMatching.use_gpu") + 1] = "0"
            run_command(cpu_cmd, on_log=on_log)
        else:
            raise

    report("sparse_reconstruction", 28, "Running GLOMAP global mapper (SfM)")
    run_command(
        [
            colmap_bin,
            "global_mapper",
            "--database_path",
            str(database_path),
            "--image_path",
            abs_images,
            "--output_path",
            str(sparse_dir),
            "--GlobalMapper.multiple_models",
            "0",
        ],
        on_log=on_log,
    )

    sparse_model = sparse_dir / "0"
    if not sparse_model.is_dir():
        # Some COLMAP versions write directly to sparse/
        if (sparse_dir / "cameras.bin").exists() or (sparse_dir / "cameras.txt").exists():
            sparse_model = sparse_dir
        else:
            raise RuntimeError("COLMAP mapper did not produce sparse/0 reconstruction")

    model_stats = inspect_sparse_model(sparse_model)
    registered = model_stats.get("registered_images")
    points = model_stats.get("num_points3d")
    summary = (
        f"Sparse reconstruction ready at {sparse_model} "
        f"| input_images={input_count} "
        f"| registered_images={registered if registered is not None else 'unknown'} "
        f"| points3D={points if points is not None else 'unknown'}"
    )
    report("undistort", 30, summary)

    if registered is not None and registered <= 0:
        raise RuntimeError(
            f"COLMAP registered 0 images (input_images={input_count}); refusing to continue to gsplat"
        )
    if registered is not None and input_count > 0 and registered < max(2, int(input_count * 0.1)):
        raise RuntimeError(
            f"COLMAP registered only {registered}/{input_count} images; reconstruction appears incomplete"
        )

    return work_dir
