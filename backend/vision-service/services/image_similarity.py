from dataclasses import dataclass
import cv2
import numpy as np


@dataclass(frozen=True)
class SimilarityReport:
    phash_before: str
    phash_after: str
    hamming_distance: int
    ssim: float
    is_duplicate_reuse: bool

    def to_dict(self) -> dict:
        return {
            "phash_before": self.phash_before,
            "phash_after": self.phash_after,
            "hamming_distance": self.hamming_distance,
            "ssim": round(self.ssim, 6),
            "is_duplicate_reuse": self.is_duplicate_reuse,
        }


def compute_phash(image: np.ndarray) -> int:
    """Compute a 64-bit DCT perceptual hash for a BGR/grayscale image."""
    if image is None or image.size == 0:
        raise ValueError("Cannot compute pHash on empty image")
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
    resized = cv2.resize(gray, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float32)
    dct = cv2.dct(resized)
    low_freq = dct[:8, :8].flatten()
    # Exclude DC term [0] so global brightness shifts do not dominate the median.
    ac_terms = low_freq[1:]
    median = float(np.median(ac_terms))
    bits = (low_freq > median).astype(np.uint8)
    value = 0
    for bit in bits:
        value = (value << 1) | int(bit)
    return value


def hamming_distance(hash_a: int, hash_b: int) -> int:
    """Return Hamming distance between two 64-bit perceptual hashes."""
    return (hash_a ^ hash_b).bit_count()


def compute_ssim(
    image_a: np.ndarray,
    image_b: np.ndarray,
    size: tuple[int, int] = (256, 256),
) -> float:
    """Compute Wang et al. (2004) SSIM on grayscale resized images."""
    if image_a is None or image_a.size == 0 or image_b is None or image_b.size == 0:
        raise ValueError("Cannot compute SSIM on empty image")
    gray_a = cv2.cvtColor(image_a, cv2.COLOR_BGR2GRAY) if image_a.ndim == 3 else image_a
    gray_b = cv2.cvtColor(image_b, cv2.COLOR_BGR2GRAY) if image_b.ndim == 3 else image_b
    a = cv2.resize(gray_a, size, interpolation=cv2.INTER_AREA).astype(np.float64)
    b = cv2.resize(gray_b, size, interpolation=cv2.INTER_AREA).astype(np.float64)

    c1 = (0.01 * 255.0) ** 2
    c2 = (0.03 * 255.0) ** 2

    mu_a = cv2.GaussianBlur(a, (11, 11), 1.5)
    mu_b = cv2.GaussianBlur(b, (11, 11), 1.5)
    mu_a_sq = mu_a * mu_a
    mu_b_sq = mu_b * mu_b
    mu_ab = mu_a * mu_b

    sigma_a_sq = cv2.GaussianBlur(a * a, (11, 11), 1.5) - mu_a_sq
    sigma_b_sq = cv2.GaussianBlur(b * b, (11, 11), 1.5) - mu_b_sq
    sigma_ab = cv2.GaussianBlur(a * b, (11, 11), 1.5) - mu_ab

    numerator = (2.0 * mu_ab + c1) * (2.0 * sigma_ab + c2)
    denominator = (mu_a_sq + mu_b_sq + c1) * (sigma_a_sq + sigma_b_sq + c2)
    ssim_map = np.where(denominator > 0, numerator / denominator, 1.0)
    return float(np.clip(np.mean(ssim_map), -1.0, 1.0))


def compare_before_after(
    before_image: np.ndarray,
    after_image: np.ndarray,
    max_duplicate_hamming: int = 6,
    min_duplicate_ssim: float = 0.92,
) -> SimilarityReport:
    """Detect whether an after-cleanup photo reuses the before-cleanup image."""
    hash_before = compute_phash(before_image)
    hash_after = compute_phash(after_image)
    dist = hamming_distance(hash_before, hash_after)
    ssim = compute_ssim(before_image, after_image)
    is_dup = (dist <= max_duplicate_hamming and ssim >= min_duplicate_ssim) or ssim >= 0.985
    return SimilarityReport(
        phash_before=f"{hash_before:016x}",
        phash_after=f"{hash_after:016x}",
        hamming_distance=dist,
        ssim=ssim,
        is_duplicate_reuse=is_dup,
    )
