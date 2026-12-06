import assert from 'node:assert/strict';
import test from 'node:test';
import { AlertStatus } from '@ecoalert/shared';
import { createAlertSchema, confirmArrivalSchema, resolveAlertSchema } from '../dtos/alert.dto';
import { alertRepository } from '../repositories/alert.repository';
import { rabbitMQService } from '../services/rabbitmq.service';
import { alertService, WorkflowActor } from '../services/alert.service';

const alertId = '507f1f77bcf86cd799439022';
const officer: WorkflowActor = { id: 'officer-mock-test', role: 'OFFICER' };

test('rejects Mock GPS flags in citizen report schema, officer check-in, and poor GPS accuracy while accepting verified GPS', async () => {
  // 1. Citizen report with isFromMockProvider: true rejected by DTO schema
  const mockCitizenPayload = {
    title: 'Rác thải cần xử lý tại tuyến đường',
    description: 'Người dân báo cáo có đống rác nhựa trên vỉa hè.',
    mediaUrls: ['https://media.example.com/mock-citizen.jpg'],
    location: { type: 'Point' as const, coordinates: [106.7009, 10.7769] as [number, number] },
    captureMetadata: {
      method: 'LIVE_CAMERA' as const,
      capturedAt: '2026-12-04T12:00:00.000Z',
      gpsAccuracyMeters: 10,
      locationSource: 'DEVICE_GPS' as const,
      isFromMockProvider: true,
    },
  };
  assert.equal(createAlertSchema.safeParse(mockCitizenPayload).success, false);
  assert.equal(
    createAlertSchema.safeParse({
      ...mockCitizenPayload,
      captureMetadata: { ...mockCitizenPayload.captureMetadata, isFromMockProvider: false },
    }).success,
    true,
  );

  // 2. Officer check-in & resolution evidence
  const repo = alertRepository as any;
  const rabbit = rabbitMQService as any;
  const oldFindById = repo.findById;
  const oldFindOneAndUpdate = repo.findOneAndUpdate;
  const oldPublishEvent = rabbit.publishEvent;

  const baseAlert = {
    _id: alertId,
    status: AlertStatus.IN_PROGRESS,
    assignedOfficerId: officer.id,
    location: { type: 'Point', coordinates: [106.7009, 10.7769] },
    checkIn: { verified: false },
    mediaUrls: ['https://media.example.com/before.jpg'],
  };

  try {
    repo.findById = async () => ({ ...baseAlert });
    repo.findOneAndUpdate = async (_query: any, update: any) => ({
      ...baseAlert,
      checkIn: update.$set.checkIn,
      arrivalLocation: update.$set.arrivalLocation,
    });
    rabbit.publishEvent = async () => undefined;

    // Mock GPS at 0m distance and 5m accuracy must still be rejected
    await assert.rejects(
      () =>
        alertService.confirmArrival(
          alertId,
          officer,
          confirmArrivalSchema.parse({
            latitude: 10.7769,
            longitude: 106.7009,
            accuracyMeters: 5,
            isFromMockProvider: true,
          }),
        ),
      /Mock GPS/,
    );

    // Poor accuracy (> 50m) rejected
    await assert.rejects(
      () =>
        alertService.confirmArrival(
          alertId,
          officer,
          confirmArrivalSchema.parse({
            latitude: 10.7769,
            longitude: 106.7009,
            accuracyMeters: 75,
            isFromMockProvider: false,
          }),
        ),
      /Độ chính xác GPS/,
    );

    // Resolution evidence carrying isFromMockProvider: true must also be rejected
    repo.findById = async () => ({
      ...baseAlert,
      checkIn: { verified: true, officerId: officer.id },
    });
    await assert.rejects(
      () =>
        alertService.resolveIncident(
          alertId,
          officer,
          resolveAlertSchema.parse({
            resolutionSummary: 'Đã thu gom xong',
            treatmentMethod: 'Thu gom và vận chuyển rác',
            evidence: [
              {
                url: 'https://media.example.com/after.jpg',
                location: {
                  latitude: 10.7769,
                  longitude: 106.7009,
                  accuracyMeters: 8,
                  isFromMockProvider: true,
                },
              },
            ],
          }),
        ),
      /Mock GPS/,
    );

    // Genuine GPS fix (isFromMockProvider: false, accuracy 10m, 0m distance) accepted
    repo.findById = async () => ({ ...baseAlert });
    const accepted = await alertService.confirmArrival(
      alertId,
      officer,
      confirmArrivalSchema.parse({
        latitude: 10.7769,
        longitude: 106.7009,
        accuracyMeters: 10,
        isFromMockProvider: false,
      }),
    );
    assert.equal(accepted.checkIn?.verified, true);
  } finally {
    repo.findById = oldFindById;
    repo.findOneAndUpdate = oldFindOneAndUpdate;
    rabbit.publishEvent = oldPublishEvent;
  }
});
