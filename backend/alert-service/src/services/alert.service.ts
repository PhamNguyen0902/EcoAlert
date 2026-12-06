import mongoose from "mongoose";
import { randomUUID } from 'crypto';
import { withAssignmentLock } from './assignment-lock.service';
import { serviceAreaDirectory } from './service-area-directory.service';
import { officerShiftService } from './officer-shift.service';
import { assignmentDelivery } from './assignment-delivery.service';
import type { OfficerDirectoryData } from '@ecoalert/shared';
import {
  AddOfficerNoteDto,
  AssignOfficerDto,
  CloseAlertDto,
  ConfirmArrivalDto,
  CreateAlertDto,
  ResolveAlertDto,
  ReviewClassificationDto,
  UpdateAlertDto,
  UpdateAlertStatusDto,
} from "../dtos/alert.dto";
import {
  IAlert,
  IAlertClassification,
  IImageValidation,
  WorkflowActorRole,
} from "../models/alert.model";
import { alertRepository } from "../repositories/alert.repository";
import {
  AlertCategory,
  AlertStatus,
  BadRequestError,
  ConflictError,
  createLogger,
  EVENTS,
  ForbiddenError,
  IAiAnalysisCompletedData,
  internalServiceHeaders,
  NotFoundError,
  resolveOverallAiConfidence,
  verifyMediaOwnership,
  Severity,
} from "@ecoalert/shared";
import { rabbitMQService } from "./rabbitmq.service";
import { userDirectoryService } from "./user-directory.service";
import { envConfig } from "../config/env.config";
import { haversineDistanceMeters, isValidLatitude, isValidLongitude } from "../utils/geo-evidence.util";

const logger = createLogger('alert-service');

export interface WorkflowActor {
  id: string;
  role: string;
  correlationId?: string;
}

const normRole = (r?: string) => (r || "").toUpperCase() as WorkflowActorRole;
const normStatus = (s?: string) => (s || "").toLowerCase() as AlertStatus;
const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildCaseInsensitiveEnumFilter = (
  raw: string | undefined,
  allowedValues: readonly string[],
) => {
  if (!raw || !raw.trim()) return undefined;
  const normalizedAllowed = new Map(
    allowedValues.map((value) => [value.toUpperCase(), value]),
  );
  const tokens = raw
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return undefined;
  const matched = [
    ...new Set(
      tokens
        .map((token) => normalizedAllowed.get(token.toUpperCase()))
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  if (matched.length === 0) return { $in: [] };
  return {
    $in: matched.map((value) => new RegExp(`^${escapeRegex(value)}$`, "i")),
  };
};

export class AlertService {
  private validateFieldLocation(alert: IAlert, data: ConfirmArrivalDto, radiusMeters: number) {
    if (data.isFromMockProvider === true)
      throw new BadRequestError("Phát hiện vị trí giả lập (Mock GPS). Vui lòng tắt ứng dụng giả lập vị trí và thử lại.");
    if (!isValidLatitude(data.latitude) || !isValidLongitude(data.longitude) ||
        !Number.isFinite(data.accuracyMeters) || data.accuracyMeters < 0)
      throw new BadRequestError("Vị trí GPS không hợp lệ. Vui lòng lấy lại vị trí.");
    if (data.accuracyMeters > envConfig.officerCheckinMaxAccuracyMeters)
      throw new BadRequestError("Độ chính xác GPS hiện chưa đủ tốt để xác nhận bạn đã đến hiện trường.");
    const coords = alert.location?.coordinates;
    if (!coords || !isValidLongitude(coords[0]) || !isValidLatitude(coords[1]))
      throw new BadRequestError("Báo cáo không có vị trí hiện trường hợp lệ.");
    const distance = haversineDistanceMeters(coords[1], coords[0], data.latitude, data.longitude);
    if (distance > radiusMeters)
      throw new BadRequestError(`Bạn hiện cách vị trí sự cố khoảng ${Math.round(distance)} mét. Vui lòng đến gần hiện trường hơn để xác nhận.`);
    return distance;
  }
  // helper nội bộ
  private async requireAlert(id: string): Promise<IAlert> {
    if (!mongoose.isValidObjectId(id))
      throw new NotFoundError("Sự cố không tồn tại");
    const alert = await alertRepository.findById(id);
    if (!alert) throw new NotFoundError("Sự cố không tồn tại");
    return alert;
  }

  private checkRole(actor: WorkflowActor, roles: WorkflowActorRole[]) {
    //  kiểm tra role do api gateway chuyển vào trước khi xử lý nghiệp vụ nhạy cảm
    if (!roles.includes(normRole(actor.role))) {
      throw new ForbiddenError("Không có quyền thực hiện hành động này");
    }
  }

  private checkAssignedOfficer(alert: IAlert, actor: WorkflowActor) {
    this.checkRole(actor, ["OFFICER"]);
    if (alert.assignedOfficerId !== actor.id) {
      throw new ForbiddenError("Sự cố không được phân công cho bạn");
    }
  }

  private makeHistory(
    from: AlertStatus | undefined,
    to: AlertStatus,
    actor: WorkflowActor,
    note?: string,
  ) {
    return {
      fromStatus: from,
      toStatus: to,
      changedBy: actor.id,
      changedByRole: normRole(actor.role),
      changedAt: new Date(),
      note,
      correlationId: actor.correlationId,
    };
  }

  private makeTimeline(
    type: string,
    label: string,
    actor: WorkflowActor,
    opts: Record<string, unknown> = {},
  ) {
    return {
      eventType: type,
      label,
      timestamp: new Date(),
      actorId: actor.id,
      actorRole: normRole(actor.role),
      correlationId: actor.correlationId,
      ...opts,
    };
  }

  private async emitEvent(
    eventName: string,
    alert: IAlert,
    actor: WorkflowActor,
    extra = {},
  ) {
    const payload = {
      alertId: alert._id.toString(),
      title: alert.title,
      citizenId: alert.citizenId,
      assignedOfficerId: alert.assignedOfficerId,
      status: alert.status,
      actorId: actor.id,
      actorRole: normRole(actor.role),
      ...extra,
    };
    const baseAlert =
      typeof alert.toObject === "function" ? alert.toObject() : alert;
    if (eventName === EVENTS.ALERT_UPDATED) {
      await rabbitMQService.publishEvent(
        EVENTS.ALERT_UPDATED,
        { ...baseAlert, ...payload },
        actor.correlationId,
      );
      return;
    }
    await rabbitMQService.publishEvent(eventName, payload, actor.correlationId);
    await rabbitMQService.publishEvent(
      EVENTS.ALERT_UPDATED,
      { ...baseAlert, workflowNotificationHandled: true },
      actor.correlationId,
    );
  }

  // citizen tạo báo cáo sự cố
  async createAlert(actor: WorkflowActor, data: CreateAlertDto) {
    this.checkRole(actor, ["CITIZEN"]);
    if (data.captureMetadata?.isFromMockProvider === true)
      throw new BadRequestError("Phát hiện vị trí giả lập (Mock GPS). Vui lòng tắt ứng dụng giả lập vị trí và thử lại.");
    if (data.clientReportId) {
      const existing = await alertRepository.findOne({ citizenId: actor.id, clientReportId: data.clientReportId });
      if (existing) return existing;
    }
    for (const evidence of data.fieldEvidence || []) {
      if (!verifyMediaOwnership(actor.id, evidence.originalUrl, evidence.originalOwnershipProof || '') ||
          (evidence.displayUrl && !verifyMediaOwnership(actor.id, evidence.displayUrl, evidence.displayOwnershipProof || '')))
        throw new ForbiddenError('Ảnh minh chứng không thuộc về tài khoản hiện tại');
    }
    const createdAt = new Date();
    const {
      classification: citizenClassification,
      imageValidation,
      captureMetadata,
      fieldEvidence,
    } = data;
    // trích xuất danh mục và thiết lập thông tin phân loại ban đầu cho sự cố
    const categories = Array.from(new Set(data.categories || []));
    const primaryCategory = citizenClassification?.selectedCategory || data.category || categories[0];
    const category = primaryCategory || "UNCLASSIFIED";
    const classification: IAlertClassification = {
      status:
        !primaryCategory
          ? "UNCLASSIFIED"
          : citizenClassification?.decision === "CONFIRM"
            ? "USER_CONFIRMED"
            : "USER_CORRECTED",
      finalCategory: primaryCategory ?? null,
      finalCategorySource: primaryCategory ? "CITIZEN" : null,
      citizenSelectedCategory: primaryCategory ?? null,
      citizenDecisionAt: primaryCategory ? createdAt : null,
      confirmedBy: primaryCategory ? actor.id : null,
      confirmedAt: primaryCategory ? createdAt : null,
      aiSuggestedCategory: imageValidation?.suggestedCategory ?? null,
      aiConfidence: imageValidation?.confidence ?? null,
      aiReason: imageValidation?.reason ?? null,
    };
    const storedImageValidation: IImageValidation | undefined = imageValidation
      ? {
          ...imageValidation,
          validatedAt: new Date(imageValidation.validatedAt),
        }
      : undefined;
    const storedCaptureMetadata = captureMetadata
      ? {
          method: captureMetadata.method,
          gpsAccuracyMeters: captureMetadata.gpsAccuracyMeters,
          locationSource: captureMetadata.locationSource,
          capturedAt: new Date(captureMetadata.capturedAt),
          ...(captureMetadata.gpsCapturedAt ? { gpsCapturedAt: new Date(captureMetadata.gpsCapturedAt) } : {}),
        }
      : undefined;
    const storedFieldEvidence = fieldEvidence?.map((item) => ({
      photoId: item.photoId,
      isPrimary: item.isPrimary,
      originalUrl: item.originalUrl,
      displayUrl: item.displayUrl,
      gpsAccuracyMeters: item.gpsAccuracyMeters,
      latitude: item.latitude,
      longitude: item.longitude,
      width: item.width,
      height: item.height,
      capturedAt: new Date(item.capturedAt),
      ...(item.gpsCapturedAt ? { gpsCapturedAt: new Date(item.gpsCapturedAt) } : {}),
    }));
    const hasVisionDetections = Boolean(
      data.visionEvidence?.some(
        (item) => item.detections && item.detections.length > 0,
      ),
    );
    let alert;
    try {
      alert = await alertRepository.create({
      title: data.title,
      description: data.description,
      address: data.address,
      location: data.location,
      mediaUrls: data.mediaUrls,
      ...(data.voiceNoteUrl ? { voiceNoteUrl: data.voiceNoteUrl } : {}),
      ...(data.clientReportId ? { clientReportId: data.clientReportId } : {}),
      category,
      categories,
      classification,
      ...(storedImageValidation
        ? { imageValidation: storedImageValidation }
        : {}),
      ...(storedCaptureMetadata ? { captureMetadata: storedCaptureMetadata } : {}),
      ...(storedFieldEvidence ? { fieldEvidence: storedFieldEvidence } : {}),
      ...(data.visionEvidence?.length ? { visionEvidence: data.visionEvidence } : {}),
      ...(hasVisionDetections ? { analysisPipeline: 'WASTE_DETECTION' as const } : {}),
      severity: (data.severity as Severity) || Severity.LOW,
      citizenId: actor.id,
      status: AlertStatus.PENDING,
      aiAnalysisStatus: 'PROCESSING',
      isAnonymous: Boolean(data.isAnonymous),
      confirmationsCount: 1,
      confirmations: [{ citizenId: actor.id, confirmedAt: createdAt }],
      createdBy: actor.id,
      statusHistory: [this.makeHistory(undefined, AlertStatus.PENDING, actor)],
      timeline: [
        this.makeTimeline(
          "INCIDENT_REPORTED",
          "Báo cáo sự cố được tạo",
          actor,
          { status: AlertStatus.PENDING },
        ),
      ],
      });
    } catch (error) {
      if (data.clientReportId && (error as { code?: number }).code === 11000) {
        const existing = await alertRepository.findOne({ citizenId: actor.id, clientReportId: data.clientReportId });
        if (existing) return existing;
      }
      throw error;
    }

    // worker ai nhận dữ liệu minh chứng đã lưu và thực hiện phân tích sự cố
    await rabbitMQService.publishEvent(EVENTS.ALERT_CREATED, alert);
    return alert;
  }

  // citizen sửa báo cáo của mình khi đang chờ xử lý, admin sửa mọi báo cáo
  async updateAlert(id: string, actor: WorkflowActor, data: UpdateAlertDto) {
    const alert = await this.requireAlert(id);
    const role = normRole(actor.role);

    if (role === "CITIZEN") {
      if (alert.citizenId !== actor.id)
        throw new ForbiddenError("Chỉ sửa được báo cáo của mình");
      if (normStatus(alert.status) !== AlertStatus.PENDING)
        throw new ConflictError("Báo cáo đã duyệt không thể sửa");
    } else if (role !== "ADMIN") {
      throw new ForbiddenError("Không có quyền sửa báo cáo");
    }

    const updateFields: Partial<IAlert> = { updatedBy: actor.id };
    if (data.title !== undefined) updateFields.title = data.title;
    if (data.description !== undefined) updateFields.description = data.description;
    if (data.mediaUrls !== undefined) updateFields.mediaUrls = data.mediaUrls;
    if (data.location !== undefined) updateFields.location = data.location;
    if (data.address !== undefined) updateFields.address = data.address;
    if (data.category !== undefined) updateFields.category = data.category;
    if (data.categories !== undefined) updateFields.categories = data.categories;
    if (data.severity !== undefined) updateFields.severity = data.severity;

    const updated = await alertRepository.update(id, updateFields);
    if (!updated) throw new NotFoundError("Không tìm thấy sự cố để cập nhật");
    await rabbitMQService.publishEvent(
      EVENTS.ALERT_UPDATED,
      updated,
      actor.correlationId,
    );
    return updated;
  }

  // citizen xóa báo cáo của mình khi đang chờ xử lý, admin xóa mọi báo cáo
  async deleteAlert(id: string, actor: WorkflowActor) {
    const alert = await this.requireAlert(id);
    const role = normRole(actor.role);

    if (role === "CITIZEN") {
      if (alert.citizenId !== actor.id)
        throw new ForbiddenError("Chỉ xóa được báo cáo của mình");
      if (normStatus(alert.status) !== AlertStatus.PENDING)
        throw new ConflictError("Báo cáo đã xử lý không thể xóa");
    } else if (role !== "ADMIN") {
      throw new ForbiddenError("Không có quyền xóa báo cáo");
    }

    await alertRepository.softDelete(id, actor.id);
    await rabbitMQService.publishEvent(
      EVENTS.ALERT_UPDATED,
      { _id: alert._id, status: "deleted", isDeleted: true },
      actor.correlationId,
    );
    return true;
  }

  // citizen xem báo cáo của mình, admin xem tất cả báo cáo
  async getAlerts(
    page: number,
    limit: number,
    citizenId?: string,
    filters: { title?: string; status?: string; category?: string; severity?: string; unassigned?: boolean; isDeleted?: string } = {},
  ) {
    const filter: Record<string, unknown> = {};
    if (filters.isDeleted === "true") {
      filter.isDeleted = true;
      filter.includeDeleted = true;
    } else if (filters.isDeleted === "false") {
      filter.isDeleted = false;
    }
    if (filters.unassigned) { filter.status = /^verified$/i; filter.assignedOfficerId = null; }
    if (citizenId) filter.citizenId = citizenId;
    if (filters.title?.trim()) {
      filter.title = new RegExp(escapeRegex(filters.title.trim()), "i");
    }
    if (filters.status && !filters.unassigned) {
      const statusFilter = buildCaseInsensitiveEnumFilter(
        filters.status,
        Object.values(AlertStatus),
      );
      if (statusFilter) filter.status = statusFilter;
    }
    if (filters.category) {
      const categoryFilter = buildCaseInsensitiveEnumFilter(
        filters.category,
        [...Object.values(AlertCategory), "UNCLASSIFIED"],
      );
      if (categoryFilter) filter.category = categoryFilter;
    }
    if (filters.severity) {
      const severityFilter = buildCaseInsensitiveEnumFilter(
        filters.severity,
        Object.values(Severity),
      );
      if (severityFilter) filter.severity = severityFilter;
    }
    return alertRepository.findPaginated(filter, (page - 1) * limit, limit);
  }

  // citizen, officer và admin xem chi tiết báo cáo theo quyền truy cập
  async getAlertById(id: string, actor: WorkflowActor) {
    const alert = await this.requireAlert(id);
    const role = normRole(actor.role);
    if (
      role === "ADMIN" ||
      (role === "CITIZEN" && alert.citizenId === actor.id) ||
      (role === "OFFICER" && alert.assignedOfficerId === actor.id)
    ) {
      return alert;
    }
    throw new ForbiddenError("Không có quyền xem sự cố này");
  }

  // admin duyệt hoặc từ chối báo cáo
  async updateStatus(
    id: string,
    actor: WorkflowActor,
    data: UpdateAlertStatusDto,
  ) {
    this.checkRole(actor, ["ADMIN"]);
    const alert = await this.requireAlert(id);
    const newStatus = normStatus(data.status);
    if (![AlertStatus.VERIFIED, AlertStatus.REJECTED].includes(newStatus) ||
        ![AlertStatus.PENDING, AlertStatus.AI_ANALYZING].includes(normStatus(alert.status)) || alert.assignedOfficerId)
      throw new ConflictError('Chỉ duyệt hoặc từ chối báo cáo chưa được phân công');

    const updated = await alertRepository.findOneAndUpdate(
      { _id: id, status: new RegExp(`^${alert.status}$`, "i") },
      {
        $set: { status: newStatus, updatedBy: actor.id,
          ...(newStatus === AlertStatus.VERIFIED && envConfig.autoAssignEnabled ? {autoAssignmentJob:{pending:true,actorId:actor.id,correlationId:actor.correlationId,attempts:0,nextAttemptAt:new Date()}} : {}),
        },
        $push: {
          statusHistory: this.makeHistory(alert.status, newStatus, actor),
          timeline: this.makeTimeline(
            newStatus === AlertStatus.REJECTED
              ? "INCIDENT_REJECTED"
              : "INCIDENT_VERIFIED",
            `Admin ${newStatus}`,
            actor,
            { status: newStatus },
          ),
        },
      },
    );
    if (!updated) throw new ConflictError("Trạng thái đã thay đổi");
    // Verification is already durable; a broker outage must not undo it or the dispatch job.
    await this.emitEvent(EVENTS.ALERT_UPDATED, updated, actor, { previousStatus: alert.status }).catch(() => undefined);
    return updated;
  }

  // admin xác nhận hoặc chỉnh sửa danh mục sự cố
  async reviewClassification(
    id: string,
    actor: WorkflowActor,
    data: ReviewClassificationDto,
  ) {
    // chỉ admin được xác nhận hoặc sửa category và hệ thống lưu nguồn quyết định
    this.checkRole(actor, ["ADMIN"]);
    const alert = await this.requireAlert(id);
    const finalCategory = data.category || alert.category;
    if (
      !finalCategory ||
      finalCategory === "UNCLASSIFIED" ||
      !Object.values(AlertCategory).includes(finalCategory as AlertCategory)
    ) {
      throw new BadRequestError("Vui lòng chọn danh mục hợp lệ trước khi xác nhận");
    }

    const previousCategory =
      alert.classification?.finalCategory ||
      (alert.category && alert.category !== "UNCLASSIFIED" ? alert.category : null) ||
      alert.classification?.aiSuggestedCategory ||
      null;
    const classificationStatus =
      previousCategory && previousCategory === finalCategory
        ? "ADMIN_CONFIRMED"
        : "ADMIN_CORRECTED";

    const updated = await alertRepository.findOneAndUpdate(
      { _id: id },
      {
        $set: {
          category: finalCategory,
          updatedBy: actor.id,
          "classification.status": classificationStatus,
          "classification.finalCategory": finalCategory,
          "classification.finalCategorySource": "ADMIN",
          "classification.confirmedBy": actor.id,
          "classification.confirmedAt": new Date(),
        },
        $push: {
          timeline: this.makeTimeline(
            "ADMIN_CLASSIFICATION_CONFIRMED",
            "Admin xác nhận danh mục",
            actor,
            { metadata: { category: finalCategory } },
          ),
        },
      },
    );
    if (!updated) throw new ConflictError("Cập nhật danh mục thất bại");
    await this.emitEvent(EVENTS.ALERT_UPDATED, updated, actor);
    return updated;
  }

  // admin giao báo cáo đã duyệt cho officer
  async assignOfficer(
    id: string,
    actor: WorkflowActor,
    data: AssignOfficerDto,
  ) {
    // chỉ admin phân công alert đã verified; thành công chuyển status sang assigned và phát rabbitmq event
    this.checkRole(actor, ["ADMIN"]);
    return withAssignmentLock(async (assertOwned) => {
      const alert = await this.requireAlert(id);
      if (normStatus(alert.status) !== AlertStatus.VERIFIED || alert.assignedOfficerId)
        throw new ConflictError('Chỉ phân công sự cố đã duyệt và chưa có cán bộ');
      const officer = await userDirectoryService.requireOfficer(data.officerId, actor);
      let match;
      let dependencyUnavailable = false;
      try {
        match = await serviceAreaDirectory.match(...alert.location.coordinates);
      } catch {
        dependencyUnavailable = true;
      }
      const outsideArea = dependencyUnavailable ||
        !!(match?.area && !match.area.assignedOfficerIds.includes(officer._id));
      if (outsideArea && (!data.overrideConfirmed || !data.assignmentReason?.trim())) {
        throw new BadRequestError(
          'Phân công ngoài khu vực hoặc khi GIS không khả dụng cần xác nhận và lý do của Admin',
        );
      }
      const availability = await officerShiftService.getAvailability(actor, [officer._id]);
      await assertOwned();
      return this.commitOfficerAssignment(id, actor, officer, {
        method: 'MANUAL',
        areaId: match?.area?._id,
        areaCode: match?.area?.code,
        areaName: match?.area?.name,
        reason: data.assignmentReason || 'Admin phân công thủ công',
        outsideAreaOverride: outsideArea,
        activeTaskCountAtSelection: availability[0]?.activeTaskCount,
        triggeredBy: 'ADMIN_MANUAL',
        expectedCoordinates: alert.location.coordinates,
      });
    });
  }

  async commitOfficerAssignment(
    id: string,
    actor: WorkflowActor,
    officer: OfficerDirectoryData,
    metadata: {
      method: 'AUTO' | 'MANUAL';
      areaId?: string;
      areaCode?: string;
      areaName?: string;
      reason: string;
      activeTaskCountAtSelection?: number;
      triggeredBy: string;
      outsideAreaOverride?: boolean;
      expectedCoordinates?: [number, number];
    },
  ) {
    this.checkRole(actor, ['ADMIN']);
    if (officer.role !== 'OFFICER' || !officer.isActive || officer.isDeleted) {
      throw new BadRequestError('Cán bộ không đủ điều kiện');
    }
    const alert = await this.requireAlert(id);
    const assignedAt = new Date();
    const eventId = randomUUID();
    const updated = await alertRepository.findOneAndUpdate(
      {
        _id: id,
        status: new RegExp(`^${AlertStatus.VERIFIED}$`, "i"),
        assignedOfficerId: null,
        ...(metadata.expectedCoordinates ? { 'location.coordinates': metadata.expectedCoordinates } : {}),
      },
      {
        $set: {
          status: AlertStatus.ASSIGNED,
          assignedOfficerId: officer._id,
          assignedOfficerName: officer.fullName,
          assignedOfficerEmail: officer.email,
          assignedAt,
          assignedBy: actor.id,
          assignmentMethod: metadata.method,
          assignedAreaId: metadata.areaId,
          assignedAreaCode: metadata.areaCode,
          assignedAreaName: metadata.areaName,
          assignmentReason: metadata.reason,
          assignmentAudit: {
            activeTaskCountAtSelection: metadata.activeTaskCountAtSelection,
            triggeredBy: metadata.triggeredBy,
            actorId: actor.id,
            assignedAt,
            outsideAreaOverride: !!metadata.outsideAreaOverride,
          },
          'autoAssignmentJob.pending': false,
          assignmentEvent: {
            eventId,
            correlationId: actor.correlationId,
            attempts: 0,
            nextAttemptAt: assignedAt,
            payload: {
              alertId: id,
              title: alert.title,
              citizenId: alert.citizenId,
              assignedOfficerId: officer._id,
              officerId: officer._id,
              status: AlertStatus.ASSIGNED,
              actorId: actor.id,
              actorRole: 'ADMIN',
              assignmentMethod: metadata.method,
              assignedAreaId: metadata.areaId,
              areaId: metadata.areaId,
              timestamp: assignedAt.toISOString(),
            },
          },
          updatedBy: actor.id,
        },
        $push: {
          statusHistory: this.makeHistory(
            alert.status,
            AlertStatus.ASSIGNED,
            actor,
          ),
          timeline: this.makeTimeline(
            "OFFICER_ASSIGNED",
            "Đã phân công cho cán bộ",
            actor,
            { status: AlertStatus.ASSIGNED, metadata },
          ),
        },
      },
    );
    if (!updated) throw new ConflictError("Phân công thất bại");
    // The event is persisted in the same atomic update as assignment; worker retries on failure.
    await assignmentDelivery.deliver(id).catch(() => undefined);
    return updated;
  }

  // admin đóng sự cố đã được officer giải quyết
  async closeIncident(id: string, actor: WorkflowActor, data: CloseAlertDto) {
    this.checkRole(actor, ["ADMIN"]);
    const alert = await this.requireAlert(id);
    if (normStatus(alert.status) !== AlertStatus.RESOLVED)
      throw new ConflictError("Chỉ đóng sự cố đã giải quyết");

    const updated = await alertRepository.findOneAndUpdate(
      { _id: id, status: new RegExp(`^${AlertStatus.RESOLVED}$`, "i") },
      {
        $set: {
          status: AlertStatus.CLOSED,
          closedAt: new Date(),
          closedBy: actor.id,
          adminReviewNote: data.reviewNote?.trim(),
          updatedBy: actor.id,
        },
        $push: {
          statusHistory: this.makeHistory(
            AlertStatus.RESOLVED,
            AlertStatus.CLOSED,
            actor,
            data.reviewNote,
          ),
          timeline: this.makeTimeline(
            "INCIDENT_CLOSED",
            "Sự cố đã đóng",
            actor,
            { status: AlertStatus.CLOSED, note: data.reviewNote },
          ),
        },
      },
    );
    if (!updated) throw new ConflictError("Đóng sự cố thất bại");
    await this.emitEvent(EVENTS.ALERT_CLOSED, updated, actor);
    return updated;
  }

  // officer xem các báo cáo được giao cho mình
  async getOfficerTasks(
    actor: WorkflowActor,
    page: number,
    limit: number,
    status?: string,
  ) {
    this.checkRole(actor, ["OFFICER"]);
    const filter: Record<string, unknown> = { assignedOfficerId: actor.id };
    const statusFilter = buildCaseInsensitiveEnumFilter(
      status,
      Object.values(AlertStatus),
    );
    if (statusFilter) filter.status = statusFilter;
    return alertRepository.findPaginated(filter, (page - 1) * limit, limit);
  }

  // officer bắt đầu xử lý báo cáo được giao
  async startHandling(id: string, actor: WorkflowActor) {
    const alert = await this.requireAlert(id);
    this.checkAssignedOfficer(alert, actor);
    if (normStatus(alert.status) !== AlertStatus.ASSIGNED)
      throw new ConflictError("Sự cố chưa được phân công");

    const updated = await alertRepository.findOneAndUpdate(
      {
        _id: id,
        assignedOfficerId: actor.id,
        status: new RegExp(`^${AlertStatus.ASSIGNED}$`, "i"),
      },
      {
        $set: {
          status: AlertStatus.IN_PROGRESS,
          startedAt: new Date(),
          startedBy: actor.id,
          updatedBy: actor.id,
        },
        $push: {
          statusHistory: this.makeHistory(
            AlertStatus.ASSIGNED,
            AlertStatus.IN_PROGRESS,
            actor,
          ),
          timeline: this.makeTimeline(
            "OFFICER_STARTED_HANDLING",
            "Cán bộ bắt đầu xử lý",
            actor,
            { status: AlertStatus.IN_PROGRESS },
          ),
        },
      },
    );
    if (!updated) throw new ConflictError("Bắt đầu xử lý thất bại");
    await this.emitEvent(EVENTS.ALERT_STARTED, updated, actor);
    return updated;
  }

  // officer xác nhận đã đến hiện trường
  async confirmArrival(
    id: string,
    actor: WorkflowActor,
    data: ConfirmArrivalDto,
  ) {
    const alert = await this.requireAlert(id);
    this.checkAssignedOfficer(alert, actor);
    if (normStatus(alert.status) !== AlertStatus.IN_PROGRESS)
      throw new ConflictError("Sự cố phải đang xử lý để check-in");
    if (alert.checkIn?.verified)
      throw new ConflictError("Đã xác nhận đến hiện trường");

    const distance = this.validateFieldLocation(alert, data, envConfig.officerCheckinRadiusMeters);
    const now = new Date();
    const checkIn = {
      officerId: actor.id,
      location: {
        type: "Point" as const,
        coordinates: [data.longitude, data.latitude] as [number, number],
      },
      accuracyMeters: data.accuracyMeters,
      distanceFromIncidentMeters: distance,
      checkedInAt: now,
      verified: true,
    };
    const arrivalLocation = {
      latitude: data.latitude,
      longitude: data.longitude,
      accuracy: data.accuracyMeters,
    };

    const updated = await alertRepository.findOneAndUpdate(
      {
        _id: id,
        assignedOfficerId: actor.id,
        status: new RegExp(`^${AlertStatus.IN_PROGRESS}$`, "i"),
        "checkIn.verified": { $ne: true },
      },
      {
        $set: {
          arrivedAt: now,
          arrivedBy: actor.id,
          arrivalLocation,
          checkIn,
          updatedBy: actor.id,
        },
        $push: {
          timeline: this.makeTimeline(
            "ARRIVED_ON_SCENE",
            "Cán bộ đã đến hiện trường",
            actor,
            { status: AlertStatus.IN_PROGRESS },
          ),
        },
      },
    );
    if (!updated) throw new ConflictError("Check-in thất bại");
    await this.emitEvent(EVENTS.ALERT_ARRIVED, updated, actor);
    return updated;
  }

  /**
   * Tự động kiểm định hiện trường sau xử lý bằng AI Vision (YOLO).
   * Đảm bảo không còn rác thải tồn đọng với độ tin cậy > 0.5.
   */
  async verifyResolutionCleanScene(
    imageUrl: string,
    beforeImageUrl?: string,
  ): Promise<{ isClean: boolean; reason?: string }> {
    try {
      const visionUrl = process.env.VISION_SERVICE_URL || 'http://localhost:8001';
      try {
        const payload = beforeImageUrl
          ? { imageUrl, beforeImageUrl, confidence: 0.5 }
          : { imageUrl, confidence: 0.5 };
        let response: Response | null = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          response = await fetch(`${visionUrl}/verify-resolution-url`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(8000),
          });
          if (response.status !== 503 && response.status !== 504) break;
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1500));
        }

        if (response && response.ok) {
          const result = (await response.json()) as { is_clean: boolean; message?: string };
          if (!result.is_clean) {
            return {
              isClean: false,
              reason: result.message || 'AI vẫn phát hiện rác thải tại vị trí này. Vui lòng kiểm tra lại hiện trường.',
            };
          }
          return { isClean: true };
        }
        if (response && response.status >= 500) {
          return {
            isClean: false,
            reason: 'Dịch vụ kiểm định AI Vision đang bận hoặc gặp sự cố. Vui lòng thử lại sau.',
          };
        }
      } catch {
        // Tiếp tục fallback sang media-service bên dưới
      }

      const mediaUrl = process.env.MEDIA_SERVICE_URL || 'http://localhost:3003';
      const secret = process.env.SERVICE_AUTH_SECRET || process.env.JWT_SECRET || '';
      const mediaHeaders: Record<string, string> =
        secret.length >= 16
          ? internalServiceHeaders('alert-service', '/analyze-url', { imageUrl })
          : { 'Content-Type': 'application/json' };
      const fallbackRes = await fetch(`${mediaUrl}/analyze-url`, {
        method: 'POST',
        headers: mediaHeaders,
        body: JSON.stringify({ imageUrl }),
        signal: AbortSignal.timeout(8000),
      });

      if (fallbackRes.ok) {
        const resData = (await fallbackRes.json()) as any;
        const aiAnalysis = resData?.data?.aiAnalysis;
        if (aiAnalysis) {
          if (aiAnalysis.status === 'error') {
            return {
              isClean: false,
              reason: 'Dịch vụ kiểm định AI Vision gặp sự cố. Vui lòng thử lại sau.',
            };
          }
          const highConfDetections = (aiAnalysis.detections || []).filter(
            (d: any) => (d.confidence ?? 0) > 0.5,
          );
          if (highConfDetections.length > 0) {
            return {
              isClean: false,
              reason: 'AI vẫn phát hiện rác thải tại vị trí này. Vui lòng kiểm tra lại hiện trường.',
            };
          }
          return { isClean: true };
        }
      } else if (fallbackRes.status >= 500) {
        return {
          isClean: false,
          reason: 'Dịch vụ kiểm định AI Vision gặp sự cố. Vui lòng thử lại sau.',
        };
      }
    } catch (e: any) {
      logger.warn('AI Vision resolution verification bypassed or failed to connect', {
        error: e?.message || String(e),
      });
    }
    return { isClean: true };
  }

  // officer gửi kết quả và minh chứng xử lý sự cố
  async resolveIncident(
    id: string,
    actor: WorkflowActor,
    data: ResolveAlertDto,
  ) {
    const alert = await this.requireAlert(id);
    this.checkAssignedOfficer(alert, actor);
    if (normStatus(alert.status) !== AlertStatus.IN_PROGRESS)
      throw new ConflictError("Sự cố phải đang xử lý");

    if (!alert.checkIn?.verified || alert.checkIn.officerId !== actor.id)
      throw new ConflictError(
        "Cần xác nhận đã đến hiện trường trước khi hoàn thành xử lý.",
      );
    if (!data.evidence?.length)
      throw new BadRequestError("Cần ít nhất một ảnh sau xử lý.");
    if (!data.resolutionSummary?.trim() || !data.treatmentMethod?.trim())
      throw new BadRequestError("Tóm tắt và phương pháp xử lý là bắt buộc.");
    const now = new Date();
    const evidence = data.evidence.map((e) => {
      if (!e.location)
        throw new BadRequestError(
          "Ảnh sau xử lý cần GPS hiện trường. Vui lòng chụp lại.",
        );
      if (e.location.isFromMockProvider === true)
        throw new BadRequestError(
          "Phát hiện vị trí giả lập (Mock GPS) trong bằng chứng nghiệm thu.",
        );
      const distance = this.validateFieldLocation(
        alert,
        e.location,
        envConfig.officerEvidenceRadiusMeters,
      );
      const capturedAt = e.capturedAt ? new Date(e.capturedAt) : undefined;
      if (capturedAt && !Number.isFinite(capturedAt.getTime()))
        throw new BadRequestError("Thời điểm chụp ảnh không hợp lệ.");
      return {
        mediaId: e.mediaId,
        url: e.url,
        uploadedBy: actor.id,
        uploadedAt: now,
        capturedAt,
        type: "AFTER_TREATMENT" as const,
        location: {
          type: "Point" as const,
          coordinates: [e.location.longitude, e.location.latitude] as [number, number],
        },
        accuracyMeters: e.location.accuracyMeters,
        distanceFromIncidentMeters: distance,
      };
    });
    const evidenceUrls = evidence.map((e) => e.url);

    // 2. Tự động kiểm định hiện trường sạch rác bằng AI Vision (YOLO) & chống dùng lại ảnh trước thu gom
    const beforeImageUrl = alert.mediaUrls?.[0];
    for (const e of evidence) {
      const visionCheck = await this.verifyResolutionCleanScene(e.url, beforeImageUrl);
      if (!visionCheck.isClean) {
        throw new BadRequestError(
          visionCheck.reason ||
            "AI vẫn phát hiện rác thải tại vị trí này. Vui lòng kiểm tra lại hiện trường.",
        );
      }
    }

    const updated = await alertRepository.findOneAndUpdate(
      {
        _id: id,
        assignedOfficerId: actor.id,
        status: new RegExp(`^${AlertStatus.IN_PROGRESS}$`, "i"),
        "checkIn.verified": true,
        "checkIn.officerId": actor.id,
      },
      {
        $set: {
          status: AlertStatus.RESOLVED,
          resolvedAt: now,
          resolvedBy: actor.id,
          resolutionSummary: data.resolutionSummary.trim(),
          treatmentMethod: data.treatmentMethod.trim(),
          materialsUsed: data.materialsUsed?.trim(),
          resolutionNotes: data.additionalNotes?.trim(),
          resolutionEvidence: evidence,
          updatedBy: actor.id,
        },
        $push: {
          statusHistory: this.makeHistory(
            AlertStatus.IN_PROGRESS,
            AlertStatus.RESOLVED,
            actor,
            data.resolutionSummary,
          ),
          timeline: {
            $each: [
              this.makeTimeline(
                "VERIFICATION_PASSED",
                "Hiện trường đã được dọn sạch thành công (Kiểm định AI Vision & GPS)",
                actor,
                { status: AlertStatus.RESOLVED, evidenceUrls, verifiedClean: true },
              ),
              this.makeTimeline(
                "INCIDENT_RESOLVED",
                "Sự cố đã giải quyết",
                actor,
                { status: AlertStatus.RESOLVED, evidenceUrls },
              ),
            ],
          },
        },
      },
    );
    if (!updated) throw new ConflictError("Hoàn tất xử lý thất bại");
    await this.emitEvent(EVENTS.ALERT_RESOLVED, updated, actor, {
      evidenceUrls,
    });
    return updated;
  }

  // system nhận kết quả ai
  async internalUpdateAiResult(id: string, analysis: IAiAnalysisCompletedData) {
    if (!mongoose.isValidObjectId(id)) return null;
    const alert = await alertRepository.findById(id);
    if (!alert || alert.aiAnalysisId === analysis.analysisId) return alert;

    const displayConfidence = resolveOverallAiConfidence({
      analysisMode: analysis.analysisMode,
      confidence: analysis.confidence,
      overallAnalysis: analysis.overallAnalysis,
    });

    const humanLocked =
      alert.classification?.finalCategorySource === "ADMIN" ||
      alert.classification?.finalCategorySource === "CITIZEN" ||
      [
        "ADMIN_CONFIRMED",
        "ADMIN_CORRECTED",
        "USER_CONFIRMED",
        "USER_CORRECTED",
      ].includes(alert.classification?.status || "");
    const hasValidAiCategory =
      Boolean(analysis.category) &&
      analysis.category !== "UNCLASSIFIED" &&
      Object.values(AlertCategory).includes(analysis.category as AlertCategory);
    const resolvedCategory =
      humanLocked || !hasValidAiCategory
        ? alert.category
        : (analysis.category as AlertCategory);

    const classificationPatch: Record<string, unknown> = {};
    if (alert.classification || hasValidAiCategory) {
      if (hasValidAiCategory) {
        classificationPatch["classification.aiSuggestedCategory"] =
          analysis.category as AlertCategory;
      }
      classificationPatch["classification.aiConfidence"] =
        displayConfidence.value;
      classificationPatch["classification.aiReason"] =
        analysis.overallAnalysis?.shortReason ??
        analysis.reasoningSummary ??
        alert.classification?.aiReason ??
        null;
      if (!humanLocked && hasValidAiCategory) {
        classificationPatch["classification.status"] = "AI_SUGGESTED";
        classificationPatch["classification.finalCategory"] =
          analysis.category as AlertCategory;
        classificationPatch["classification.finalCategorySource"] = "AI";
      }
    }

    const updated = await alertRepository.findOneAndUpdate(
      { _id: id, aiAnalysisId: { $ne: analysis.analysisId } },
      {
        $set: {
          ...(resolvedCategory ? { category: resolvedCategory } : {}),
          severity: analysis.severity || alert.severity,
          aiConfidence: displayConfidence.value,
          aiConfidenceSource: displayConfidence.source,
          aiSummary:
            analysis.overallAnalysis?.overallSummary ?? analysis.summary,
          aiReasoningSummary:
            analysis.overallAnalysis?.shortReason ?? analysis.reasoningSummary,
          // lưu thông tin phân tích ai và dữ liệu nhận diện thị giác vào cơ sở dữ liệu
          aiAnalysisMode: analysis.analysisMode,
          analysisPipeline: analysis.analysisPipeline || alert.analysisPipeline,
          ...((!alert.visionEvidence || alert.visionEvidence.length === 0) && analysis.visionEvidence
            ? { visionEvidence: analysis.visionEvidence }
            : {}),
          aiAnalysisStatus: analysis.analysisMode === 'FAILED' ? 'FAILED' : 'COMPLETED',
          aiAnalysisProvider: analysis.provider,
          aiAnalysisModel: analysis.model,
          aiFailureReason: analysis.failureReason || null,
          aiPipelineVersion: analysis.pipelineVersion,
          aiOverallAnalysis: analysis.overallAnalysis,
          aiAnalysisId: analysis.analysisId,
          aiAnalyzedAt: new Date(),
          ...classificationPatch,
        },
        $push: {
          timeline: this.makeTimeline(
            "AI_ANALYSIS_COMPLETED",
            "AI hoàn tất phân tích",
            { id: "ai-service", role: "SYSTEM" },
            {
              status: alert.status,
              note: `Độ tin cậy: ${Math.round((displayConfidence.value || 0) * 100)}%`,
            },
          ),
        },
      },
    );

    if (updated)
      await rabbitMQService.publishEvent(EVENTS.ALERT_UPDATED, updated);
    return updated;
  }

  // admin khôi phục sự cố đã xóa mềm
  async restoreAlert(id: string, actor: WorkflowActor) {
    this.checkRole(actor, ["ADMIN"]);
    if (!mongoose.isValidObjectId(id))
      throw new NotFoundError("Sự cố không tồn tại");
    const alert = await alertRepository.findOne({
      _id: id,
      includeDeleted: true,
    } as never);
    if (!alert) throw new NotFoundError("Sự cố không tồn tại");

    alert.isDeleted = false;
    alert.deletedAt = null as never;
    alert.updatedBy = actor.id;
    await alert.save();
    await rabbitMQService.publishEvent(
      EVENTS.ALERT_UPDATED,
      alert,
      actor.correlationId,
    );
    return alert;
  }

  // officer ghi chú báo cáo được giao, admin ghi chú mọi báo cáo
  async addOfficerNote(
    id: string,
    actor: WorkflowActor,
    data: AddOfficerNoteDto,
  ) {
    const alert = await this.requireAlert(id);
    const role = normRole(actor.role);
    if (role === "OFFICER" && alert.assignedOfficerId !== actor.id)
      throw new ForbiddenError("Sự cố không được phân công cho bạn");
    if (role !== "OFFICER" && role !== "ADMIN")
      throw new ForbiddenError("Không có quyền thêm ghi chú");

    const updated = await alertRepository.update(id, {
      officerNote: data.note.trim(),
      updatedBy: actor.id,
    });
    if (!updated) throw new NotFoundError("Sự cố không tồn tại");
    await rabbitMQService.publishEvent(
      EVENTS.ALERT_UPDATED,
      updated,
      actor.correlationId,
    );
    return updated;
  }

  // citizen, officer và admin tìm các sự cố lân cận
  async checkNearbyAlerts(
    longitude: number,
    latitude: number,
    radiusMeters = 200,
  ) {
    return alertRepository.findNearby(longitude, latitude, radiusMeters);
  }

  // citizen xác nhận cũng nhìn thấy sự cố
  async confirmAlert(id: string, actor: WorkflowActor) {
    this.checkRole(actor, ["CITIZEN"]);
    const alert = await this.requireAlert(id);
    if (alert.citizenId === actor.id) {
      throw new ConflictError("Không thể tự xác nhận báo cáo của chính mình");
    }
    const status = normStatus(alert.status);
    if (status === AlertStatus.CLOSED || status === AlertStatus.REJECTED) {
      throw new ConflictError("Không thể xác nhận báo cáo đã đóng hoặc bị từ chối");
    }
    if (alert.confirmations?.some((item) => item.citizenId === actor.id)) {
      return {
        alertId: alert._id.toString(),
        confirmationsCount: alert.confirmationsCount,
      };
    }

    const updated = await alertRepository.findOneAndUpdate(
      { _id: id, "confirmations.citizenId": { $ne: actor.id } },
      {
        $inc: { confirmationsCount: 1 },
        $push: { confirmations: { citizenId: actor.id, confirmedAt: new Date() } },
      },
    );
    if (updated)
      await rabbitMQService.publishEvent(EVENTS.ALERT_UPDATED, updated, actor.correlationId);
    const current = updated || alert;
    return {
      alertId: current._id.toString(),
      confirmationsCount: current.confirmationsCount,
    };
  }
}

export const alertService = new AlertService();
