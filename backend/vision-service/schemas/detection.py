from pydantic import BaseModel, Field


class BoundingBox(BaseModel):
    x1: float
    y1: float
    x2: float
    y2: float


class DetectionResult(BaseModel):
    class_id: int
    class_name: str
    confidence: float = Field(ge=0, le=1)
    bounding_box: BoundingBox
    model_id: str = ""
    original_class_name: str = ""
    original_class_id: int = -1
    needs_review: bool = False
    sources: list[dict] = Field(default_factory=list)


class ImageMetadata(BaseModel):
    width: int
    height: int


class DetectionResponse(BaseModel):
    success: bool = True
    image: ImageMetadata
    count: int
    detections: list[DetectionResult]
    degraded: bool = False
    model_errors: dict[str, str] = Field(default_factory=dict)
    model_timings_ms: dict[str, float] = Field(default_factory=dict)
    inference_ms: float = 0


class VerifyResolutionResponse(BaseModel):
    is_clean: bool
    status: str  # "clean" | "waste_detected" | "duplicate_before_image"
    remaining_waste_count: int
    detections: list[DetectionResult]
    message: str
    similarity: dict | None = None


class VerifyResolutionUrlRequest(BaseModel):
    imageUrl: str = Field(min_length=1, max_length=2048)
    beforeImageUrl: str | None = Field(default=None, max_length=2048)
    confidence: float = Field(default=0.5, gt=0, le=1)
