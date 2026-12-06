from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import cv2
from fastapi import FastAPI
from fastapi.testclient import TestClient
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from routers.detection import router
from services.detector import MultiModelDetector
from services.image_similarity import compare_before_after, compute_phash, compute_ssim, hamming_distance
from services.settings import ModelConfig, VisionSettings


class _FakeModel:
    def __init__(self):
        self.names = {0: "plastic_bottle"}

    def predict(self, **kwargs):
        return [type("Result", (), {"boxes": []})()]


def _synthetic_scene(seed: int = 42, with_waste_patch: bool = True) -> np.ndarray:
    rng = np.random.default_rng(seed)
    y_grad, x_grad = np.mgrid[0:240, 0:320]
    base = np.stack([
        (80 + 0.35 * x_grad + 0.25 * y_grad) % 255,
        (110 + 0.20 * x_grad + 0.40 * y_grad) % 255,
        (95 + 0.30 * x_grad + 0.15 * y_grad) % 255,
    ], axis=-1).astype(np.float32)
    noise = rng.normal(0, 14, size=base.shape)
    img = np.clip(base + noise, 0, 255).astype(np.uint8)
    cv2.rectangle(img, (0, 0), (320, 60), (165, 175, 190), -1)
    cv2.line(img, (0, 62), (320, 62), (235, 235, 235), 3)
    for x in range(15, 315, 48):
        cv2.rectangle(img, (x, 105), (x + 22, 122), (200, 195, 180), -1)
    if with_waste_patch:
        cv2.rectangle(img, (70, 80), (245, 210), (25, 55, 215), -1)
        cv2.circle(img, (155, 145), 40, (245, 245, 245), -1)
    return img


class EvidenceSimilarityTests(unittest.TestCase):
    def setUp(self):
        self.model_path = Path(__file__).resolve().parent / "mock-sim.pt"
        orig_is_file = Path.is_file
        p = patch.object(Path, "is_file", lambda path: True if path == self.model_path else orig_is_file(path))
        p.start()
        self.addCleanup(p.stop)
        cfg = (ModelConfig("ecoalert_general", self.model_path, label_map={"plastic_bottle": "plastic_bottle"}),)
        settings = VisionSettings(self.model_path, 0.25, 640, "cpu", 10_000_000, cfg, {"plastic_bottle": 0}, ())
        self.detector = MultiModelDetector(settings, lambda _: _FakeModel())
        self.detector.load_model()

    def test_phash_and_ssim_detect_identical_and_recompressed_reuse(self):
        before = _synthetic_scene(with_waste_patch=True)
        # Recompress with JPEG + add corner timestamp watermark
        recompressed = cv2.imdecode(cv2.imencode(".jpg", before, [cv2.IMWRITE_JPEG_QUALITY, 75])[1], cv2.IMREAD_COLOR)
        cv2.putText(recompressed, "2026-12-04 10.77,106.70", (8, 232), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (255, 255, 255), 1)

        report_same = compare_before_after(before, before)
        self.assertEqual(report_same.hamming_distance, 0)
        self.assertGreater(report_same.ssim, 0.999)
        self.assertTrue(report_same.is_duplicate_reuse)

        report_recomp = compare_before_after(before, recompressed)
        self.assertLessEqual(report_recomp.hamming_distance, 6)
        self.assertGreaterEqual(report_recomp.ssim, 0.92)
        self.assertTrue(report_recomp.is_duplicate_reuse)

    def test_cleaned_or_different_scene_is_not_flagged_as_duplicate(self):
        before = _synthetic_scene(seed=7, with_waste_patch=True)
        after_cleaned = _synthetic_scene(seed=7, with_waste_patch=False)
        unrelated = np.flipud(_synthetic_scene(seed=99, with_waste_patch=False))

        report_clean = compare_before_after(before, after_cleaned)
        self.assertFalse(report_clean.is_duplicate_reuse)
        self.assertLess(report_clean.ssim, 0.92)

        dist_unrelated = hamming_distance(compute_phash(before), compute_phash(unrelated))
        self.assertGreater(dist_unrelated, 6)
        self.assertLess(compute_ssim(before, unrelated), 0.7)

    def test_verify_resolution_url_rejects_reused_before_image_and_allows_cleaned_image(self):
        before_bytes = cv2.imencode(".jpg", _synthetic_scene(with_waste_patch=True))[1].tobytes()
        after_clean_bytes = cv2.imencode(".jpg", _synthetic_scene(with_waste_patch=False))[1].tobytes()

        url_map = {
            "https://s3.example.com/before.jpg": before_bytes,
            "https://s3.example.com/after-reused.jpg": before_bytes,
            "https://s3.example.com/after-clean.jpg": after_clean_bytes,
        }

        app = FastAPI()
        app.state.detector = self.detector
        app.include_router(router)

        with patch("routers.detection._download_image_bytes", side_effect=lambda url, *_: url_map[url]):
            with TestClient(app) as client:
                dup_res = client.post(
                    "/verify-resolution-url",
                    json={
                        "imageUrl": "https://s3.example.com/after-reused.jpg",
                        "beforeImageUrl": "https://s3.example.com/before.jpg",
                        "confidence": 0.5,
                    },
                )
                self.assertEqual(dup_res.status_code, 200)
                dup_body = dup_res.json()
                self.assertFalse(dup_body["is_clean"])
                self.assertEqual(dup_body["status"], "duplicate_before_image")
                self.assertTrue(dup_body["similarity"]["is_duplicate_reuse"])

                clean_res = client.post(
                    "/verify-resolution-url",
                    json={
                        "imageUrl": "https://s3.example.com/after-clean.jpg",
                        "beforeImageUrl": "https://s3.example.com/before.jpg",
                        "confidence": 0.5,
                    },
                )
                self.assertEqual(clean_res.status_code, 200)
                clean_body = clean_res.json()
                self.assertTrue(clean_body["is_clean"])
                self.assertEqual(clean_body["status"], "clean")
                self.assertFalse(clean_body["similarity"]["is_duplicate_reuse"])


if __name__ == "__main__":
    unittest.main()
