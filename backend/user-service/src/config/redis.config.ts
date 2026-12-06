import Redis from 'ioredis';
import { envConfig } from './env.config';
import { createLogger } from '@ecoalert/shared';

const logger = createLogger('user-service');

export const redisClient = new Redis(envConfig.redisUrl, {
  connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS ?? 10_000),
  maxRetriesPerRequest: 3,
  retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
});

redisClient.on('connect', () => logger.info('Connected to Redis'));
redisClient.on('error', (err) => logger.error('Redis error:', err));
