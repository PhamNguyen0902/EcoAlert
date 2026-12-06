import os
import shutil
import subprocess
from pathlib import Path


def is_graph_ready(data_dir: Path) -> bool:
    active_file = data_dir / "active.txt"
    if not active_file.exists() or active_file.stat().st_size == 0:
        return False
    active = active_file.read_text(encoding="utf-8").strip()
    if not active:
        return False
    graph_dir = data_dir / active
    if not graph_dir.exists():
        return False
    res = subprocess.run(
        ["sh", "/scripts/validate-graph.sh", str(graph_dir)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return res.returncode == 0


def main() -> None:
    data_dir = Path(os.getenv("OSRM_DATA_DIR", "/data").strip() or "/data")
    data_dir.mkdir(parents=True, exist_ok=True)

    if is_graph_ready(data_dir):
        print("[bootstrap-osrm] OSRM HCMC graph already present and valid; skipping S3 download.")
        return

    bucket = os.getenv("AWS_S3_BUCKET_NAME", "").strip()
    region = os.getenv("AWS_REGION", "ap-southeast-1").strip() or "ap-southeast-1"
    s3_key = os.getenv("OSRM_S3_KEY", "bootstrap/osrm/osrm-hcm-graph.tar.gz").strip()

    if not bucket:
        raise RuntimeError(
            "OSRM graph is missing in /data and AWS_S3_BUCKET_NAME is not configured."
        )

    import boto3

    expected_owner = (
        os.getenv("AWS_S3_BUCKET_OWNER_ACCOUNT_ID", "").strip()
        or boto3.client("sts", region_name=region).get_caller_identity()["Account"]
    )
    client = boto3.client("s3", region_name=region)
    tmp_archive = data_dir / ".osrm-hcm-graph.tar.gz.tmp"
    print(f"[bootstrap-osrm] Downloading s3://{bucket}/{s3_key} -> {data_dir}")
    try:
        response = client.get_object(
            Bucket=bucket,
            Key=s3_key,
            ExpectedBucketOwner=expected_owner,
        )
        with tmp_archive.open("wb") as out_file:
            shutil.copyfileobj(response["Body"], out_file, length=1024 * 1024)
        size_mb = tmp_archive.stat().st_size / (1024 * 1024)
        print(f"[bootstrap-osrm] Downloaded archive ({size_mb:.2f} MB), extracting...")
        subprocess.run(["tar", "-xzf", str(tmp_archive), "-C", str(data_dir)], check=True)
    finally:
        if tmp_archive.exists():
            tmp_archive.unlink()

    if not is_graph_ready(data_dir):
        raise RuntimeError("Extracted OSRM graph failed validation in /data")
    print("[bootstrap-osrm] OSRM HCMC graph extracted and validated successfully.")


if __name__ == "__main__":
    main()
