import test from 'node:test';
import assert from 'node:assert/strict';
import { EVENTS } from '@ecoalert/shared';
import { OfficerShift } from '../models/officer-shift.model';
import { officerShiftService } from '../services/officer-shift.service';
import { rabbitMQService } from '../services/rabbitmq.service';

test('officerShiftService publishes officer.shift.updated on startShift/endShift and ignores RabbitMQ failures', async () => {
  const originalCreate = OfficerShift.create;
  const originalFindOneAndUpdate = OfficerShift.findOneAndUpdate;
  const originalPublish = rabbitMQService.publishEvent.bind(rabbitMQService);

  const actor = {
    id: '507f1f77bcf86cd799439011',
    role: 'OFFICER',
  };
  const location = {
    longitude: 106.7,
    latitude: 10.77,
    accuracyMeters: 15,
  };

  const published: Array<{ routingKey: string; data: unknown }> = [];
  let shouldFailPublish = false;

  (OfficerShift as any).create = async (doc: Record<string, unknown>) => ({
    _id: '507f1f77bcf86cd799439091',
    ...doc,
  });
  (OfficerShift as any).findOneAndUpdate = async () => ({
    _id: '507f1f77bcf86cd799439091',
    officerId: actor.id,
    status: 'COMPLETED',
  });
  rabbitMQService.publishEvent = async (routingKey: string, data: unknown) => {
    if (shouldFailPublish) {
      throw new Error('RabbitMQ channel unavailable');
    }
    published.push({ routingKey, data });
  };

  try {
    await officerShiftService.startShift(actor, location);
    await officerShiftService.endShift(actor, location);

    assert.deepEqual(published, [
      {
        routingKey: EVENTS.OFFICER_SHIFT_UPDATED,
        data: {
          officerId: actor.id,
          shiftStatus: 'ON_SHIFT',
          shiftId: '507f1f77bcf86cd799439091',
        },
      },
      {
        routingKey: EVENTS.OFFICER_SHIFT_UPDATED,
        data: {
          officerId: actor.id,
          shiftStatus: 'OFF_SHIFT',
          shiftId: '507f1f77bcf86cd799439091',
        },
      },
    ]);

    shouldFailPublish = true;
    await assert.doesNotReject(() => officerShiftService.startShift(actor, location));
    await assert.doesNotReject(() => officerShiftService.endShift(actor, location));
  } finally {
    (OfficerShift as any).create = originalCreate;
    (OfficerShift as any).findOneAndUpdate = originalFindOneAndUpdate;
    rabbitMQService.publishEvent = originalPublish;
  }
});
