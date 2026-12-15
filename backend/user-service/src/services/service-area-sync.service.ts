import { createLogger, internalServiceRequest } from '@ecoalert/shared';
import { envConfig } from '../config/env.config';

const logger = createLogger('user-service');
const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;

export class ServiceAreaSyncService {
  /**
   * Synchronize a user's Officer eligibility with gis-service without failing user mutations
   * when gis-service is transiently unreachable.
   */
  async syncOfficerEligibility(
    userId: string,
    eligibleOfficer: boolean,
  ): Promise<void> {
    const normalizedId = String(userId || '').trim().toLowerCase();
    if (!OBJECT_ID_REGEX.test(normalizedId)) return;

    const baseUrl = (process.env.GIS_SERVICE_URL || envConfig.gisServiceUrl || '')
      .trim()
      .replace(/\/+$/, '');
    if (!baseUrl) return;

    try {
      await internalServiceRequest(
        baseUrl,
        '/service-areas/internal/sync-officer',
        'user-service',
        { userId: normalizedId, eligibleOfficer },
      );
    } catch (error) {
      logger.warn('Failed to sync officer eligibility with gis-service', {
        userId: normalizedId,
        eligibleOfficer,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export const serviceAreaSyncService = new ServiceAreaSyncService();
