import { ConflictError, createLogger, EVENTS, ForbiddenError } from '@ecoalert/shared';
import { envConfig } from '../config/env.config';
import { ShiftLocationDto } from '../dtos/alert.dto';
import { Alert } from '../models/alert.model';
import { OfficerShift } from '../models/officer-shift.model';
import type { WorkflowActor } from './alert.service';
import { rabbitMQService } from './rabbitmq.service';
import { userDirectoryService, UserDirectoryItem } from './user-directory.service';

const logger = createLogger('alert-service:shift');

export type WorkloadLevel = 'NORMAL' | 'MODERATE' | 'HIGH';
// Dịch vụ ca trực của nhân viên tuần tra để quản lý các ca trực, bao gồm bắt đầu, kết thúc.
interface OfficerShiftSummary {
  _id: unknown;
  officerId: string;
  status: 'ACTIVE' | 'COMPLETED';
  startedAt: Date;
  endedAt?: Date;
  startLocation: { type: 'Point'; coordinates: [number, number]; accuracyMeters: number };
  endLocation?: { type: 'Point'; coordinates: [number, number]; accuracyMeters: number };
}

export interface OfficerAvailability {
  officer: UserDirectoryItem;
  lastAssignedAt?: Date;
  shiftStatus: 'ON_SHIFT' | 'OFF_SHIFT';
  activeTaskCount: number;
  assignedCount: number;
  inProgressCount: number;
  workloadLevel: WorkloadLevel;
  currentShift?: OfficerShiftSummary | null;
}

const requireOfficer = (actor: WorkflowActor) => {
  if (actor.role?.toUpperCase() !== 'OFFICER') {
    throw new ForbiddenError('Only Officers can manage their own shifts');
  }
};

const toLocation = (data: ShiftLocationDto) => ({
  type: 'Point' as const,
  coordinates: [data.longitude, data.latitude] as [number, number],
  accuracyMeters: data.accuracyMeters,
});

const workloadLevelFor = (activeTaskCount: number): WorkloadLevel => {
  if (activeTaskCount >= envConfig.officerWorkloadHighThreshold) return 'HIGH';
  if (activeTaskCount >= envConfig.officerWorkloadModerateThreshold) return 'MODERATE';
  return 'NORMAL';
};

export class OfficerShiftService {
  private async notifyShiftChange(
    officerId: string,
    shiftStatus: 'ON_SHIFT' | 'OFF_SHIFT',
    shiftId: string,
  ) {
    try {
      await rabbitMQService.publishEvent(EVENTS.OFFICER_SHIFT_UPDATED, {
        officerId,
        shiftStatus,
        shiftId,
      });
    } catch (error) {
      logger.warn('Failed to publish officer shift update event', {
        officerId,
        shiftStatus,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async startShift(actor: WorkflowActor, location: ShiftLocationDto) {
    requireOfficer(actor);
    if (location.accuracyMeters > envConfig.officerMaxGpsAccuracyMeters) {
      throw new ConflictError('GPS accuracy is insufficient to start a shift. Please retry in a clearer location.');
    }
    try {
      const shift = await OfficerShift.create({
        officerId: actor.id,
        status: 'ACTIVE',
        startedAt: new Date(),
        startLocation: toLocation(location),
        createdBy: actor.id,
      });
      await this.notifyShiftChange(actor.id, 'ON_SHIFT', String(shift._id));
      return shift;
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: number }).code === 11000) {
        throw new ConflictError('You already have an active shift');
      }
      throw error;
    }
  }

  async endShift(actor: WorkflowActor, location: ShiftLocationDto) {
    requireOfficer(actor);
    if (location.accuracyMeters > envConfig.officerMaxGpsAccuracyMeters) {
      throw new ConflictError('GPS accuracy is insufficient to end a shift. Please retry in a clearer location.');
    }
    const endedAt = new Date();
    const shift = await OfficerShift.findOneAndUpdate(
      { officerId: actor.id, status: 'ACTIVE', isDeleted: false },
      { $set: { status: 'COMPLETED', endedAt, endLocation: toLocation(location), updatedBy: actor.id } },
      { new: true, runValidators: true },
    );
    if (!shift) throw new ConflictError('No active shift exists to end');
    await this.notifyShiftChange(actor.id, 'OFF_SHIFT', String(shift._id));
    return shift;
  }

  async getCurrentShift(actor: WorkflowActor) {
    requireOfficer(actor);
    return OfficerShift.findOne({ officerId: actor.id, status: 'ACTIVE', isDeleted: false }).sort({ startedAt: -1 });
  }

  async getShiftHistory(actor: WorkflowActor, limit = 20) {
    requireOfficer(actor);
    return OfficerShift.find({ officerId: actor.id, isDeleted: false }).sort({ startedAt: -1 }).limit(limit);
  }

  async getAvailability(actor: WorkflowActor, officerIds?: string[]): Promise<OfficerAvailability[]> {
    if (actor.role?.toUpperCase() !== 'ADMIN') {
      throw new ForbiddenError('Only Admins can view Officer availability');
    }
    const [officers, shifts, workloadRows] = await Promise.all([
      userDirectoryService.listOfficers(actor,officerIds),
      OfficerShift.find({ status: 'ACTIVE', isDeleted: false, ...(officerIds ? {officerId:{$in:officerIds}} : {}) }).lean(),
      Alert.aggregate<{ _id: string; assignedCount: number; inProgressCount: number; lastAssignedAt?: Date }>([
        // Historical timestamps include resolved/closed tasks; counts still include active tasks only.
        { $match: { isDeleted: false, assignedOfficerId: officerIds ? {$in:officerIds} : { $exists: true, $ne: null } } },
        { $group: {
          _id: '$assignedOfficerId',
          lastAssignedAt: { $max: '$assignedAt' },
          assignedCount: { $sum: { $cond: [{ $regexMatch: { input: '$status', regex: /^assigned$/i } }, 1, 0] } },
          inProgressCount: { $sum: { $cond: [{ $regexMatch: { input: '$status', regex: /^in_progress$/i } }, 1, 0] } },
        } },
      ]),
    ]);
    const shiftsByOfficer = new Map(shifts.map((shift) => [shift.officerId, shift]));
    const workloadByOfficer = new Map(workloadRows.map((row) => [String(row._id), row]));
    return officers.map((officer) => {
      const workload = workloadByOfficer.get(officer._id);
      const assignedCount = workload?.assignedCount || 0;
      const inProgressCount = workload?.inProgressCount || 0;
      const activeTaskCount = assignedCount + inProgressCount;
      const currentShift = shiftsByOfficer.get(officer._id) || null;
      return {
        officer,
        shiftStatus: (currentShift ? 'ON_SHIFT' : 'OFF_SHIFT') as 'ON_SHIFT' | 'OFF_SHIFT',
        assignedCount,
        inProgressCount,
        activeTaskCount,
        workloadLevel: workloadLevelFor(activeTaskCount),
        lastAssignedAt: workload?.lastAssignedAt,
        currentShift: currentShift as unknown as OfficerShiftSummary | null,
      };
    }).sort((left, right) => {
      if (left.shiftStatus !== right.shiftStatus) return left.shiftStatus === 'ON_SHIFT' ? -1 : 1;
      return left.activeTaskCount - right.activeTaskCount || left.officer.fullName.localeCompare(right.officer.fullName);
    });
  }
}

export const officerShiftService = new OfficerShiftService();
export const getWorkloadLevel = workloadLevelFor;
