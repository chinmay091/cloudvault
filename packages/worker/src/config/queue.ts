import { Queue, Worker, Job } from 'bullmq';
import IORedis from 'ioredis';

/**
 * Queue Configuration
 * Centralized configuration for BullMQ queues
 */

// Redis connection for BullMQ
const getRedisConnection = () => {
  const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
  return new IORedis(redisUrl, {
    maxRetriesPerRequest: null, // Required by BullMQ
  });
};

// Shared connection for all queues
let connection: IORedis | null = null;

export function getConnection(): IORedis {
  if (!connection) {
    connection = getRedisConnection();
  }
  return connection;
}

// Queue names
export const QUEUE_NAMES = {
  FILE_PROCESSING: 'file-processing',
  CLEANUP: 'cleanup',
  WEBHOOKS: 'webhooks',
} as const;

// Job types for file processing
// One job per file: verify the stored object, compute its SHA-256, mark it PROCESSED
export const FILE_JOBS = {
  PROCESS_FILE: 'process-file',
} as const;

// Job types for cleanup
export const CLEANUP_JOBS = {
  EXPIRE_UPLOADS: 'expire-uploads',
} as const;

// Job types for webhooks
export const WEBHOOK_JOBS = {
  DELIVER: 'deliver',
} as const;

// 8 tries over about two hours: after 1, 2, 4, ... 64 minutes
export const WEBHOOK_JOB_OPTIONS = {
  attempts: 8,
  backoff: { type: 'exponential' as const, delay: 60 * 1000 },
  // The database keeps the history
  removeOnComplete: true,
  removeOnFail: true,
};

// Job data interfaces
export interface WebhookJobData {
  deliveryId: string;
}

export interface FileJobData {
  fileId: string;
  organizationId: string;
  key: string;
  bucket: string;
  mimeType: string;
  correlationId?: string;
}

export interface CleanupJobData {
  fileId: string;
  organizationId: string;
  key: string;
  bucket: string;
  reason: string;
}

// Default job options
export const DEFAULT_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 1000,
  },
  removeOnComplete: {
    count: 100, // Keep last 100 completed jobs
    age: 24 * 60 * 60, // Keep for 24 hours
  },
  removeOnFail: {
    count: 500, // Keep last 500 failed jobs
    age: 7 * 24 * 60 * 60, // Keep for 7 days
  },
};

// Create a queue
export function createQueue(name: string): Queue {
  return new Queue(name, {
    connection: getConnection(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
}

// Close connection on shutdown
export async function closeConnection(): Promise<void> {
  if (connection) {
    await connection.quit();
    connection = null;
  }
}
