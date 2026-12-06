import json
import os
from pathlib import Path


def resolve_config_path(base_dir: Path) -> Path:
    raw = os.getenv("YOLO_MODELS_CONFIG", "config/models.json").strip() or "config/models.json"
    candidate = Path(raw)
    return candidate if candidate.is_absolute() else base_dir / candidate


def collect_model_paths(base_dir: Path) -> list[Path]:
    config_path = resolve_config_path(base_dir)
    if not config_path.exists():
        print(f"[bootstrap] Models config not found at {config_path}; skipping.")
        return []

    data = json.loads(config_path.read_text(encoding="utf-8"))
    paths: list[Path] = []
    for entry in data.get("models", []):
        if not entry.get("enabled", True):
            continue
        raw_path = str(entry.get("path", "")).strip()
        if not raw_path:
            continue
        p = Path(raw_path)
        paths.append(p if p.is_absolute() else base_dir / p)
    return paths


def main() -> None:
    base_dir = Path(__file__).resolve().parent
    model_paths = collect_model_paths(base_dir)
    if not model_paths:
        return

    missing = [p for p in model_paths if not p.exists() or p.stat().st_size == 0]
    if not missing:
        print("[bootstrap] All YOLO model weights already present; skipping S3 bootstrap.")
        return

    bucket = os.getenv("AWS_S3_BUCKET_NAME", "").strip()
    region = os.getenv("AWS_REGION", "ap-southeast-1").strip() or "ap-southeast-1"
    prefix = os.getenv("VISION_S3_MODELS_PREFIX", "bootstrap/models").strip().strip("/")

    if not bucket:
        print(
            "[bootstrap] WARNING: Missing YOLO model weights and AWS_S3_BUCKET_NAME is not set; skipping download."
        )
        return

    import boto3

    expected_owner = (
        os.getenv("AWS_S3_BUCKET_OWNER_ACCOUNT_ID", "").strip()
        or boto3.client("sts", region_name=region).get_caller_identity()["Account"]
    )
    client = boto3.client("s3", region_name=region)
    for target in missing:
        target.parent.mkdir(parents=True, exist_ok=True)
        key = f"{prefix}/{target.name}" if prefix else target.name
        tmp_path = target.with_suffix(target.suffix + ".tmp")
        print(f"[bootstrap] Downloading s3://{bucket}/{key} -> {target}")
        try:
            client.download_file(
                bucket,
                key,
                str(tmp_path),
                ExtraArgs={"ExpectedBucketOwner": expected_owner},
            )
            os.replace(tmp_path, target)
            size_mb = target.stat().st_size / (1024 * 1024)
            print(f"[bootstrap] Downloaded {target.name} ({size_mb:.2f} MB)")
        except Exception:
            if tmp_path.exists():
                tmp_path.unlink()
            raise


if __name__ == "__main__":
    main()
