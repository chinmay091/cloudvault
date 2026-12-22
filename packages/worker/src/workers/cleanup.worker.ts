import { Worker, Queue } from 'bullmq';
import { getConnection, QUEUE_NAMES, CLEANUP_JOBS, DEFAULT_JOB_OPTIONS } from '../config/queue.js';
import { prisma } from '../lib/prisma.js';
import { deleteObject } from '../lib/storage.js';
import { FileStatus } from '../../generated/prisma/index.js';

/**
 * Cleanup Worker
 * Expires uploads that were never confirmed: once the upload URL can no longer be used,
 * the PENDING_UPLOAD record is marked FAILED and any object the client did upload is deleted.
 */

const GRACE_SECONDS = 5 * 60;
const BATCH_SIZE = 500;
const RUN_EVERY_MS = 15 * 60 * 1000;

export async function expireStaleUploads(now = new Date()): Promise<number> {
  const uploadExpiry = parseInt(process.env.UPLOAD_URL_EXPIRY || '3600', 10);
  const cutoff = new Date(now.getTime() - (uploadExpiry + GRACE_SECONDS) * 1000);

  // Stale pending uploads, plus expired ones whose object delete failed on an earlier run
  const files = await prisma.file.findMany({
    where: {
      OR: [
        { status: FileStatus.PENDING_UPLOAD, createdAt: { lt: cutoff } },
        { status: FileStatus.FAILED, processingState: { path: ['objectDeleted'], equals: false } },
      ],
    },
    select: { id: true, organizationId: true, bucket: true, key: true, status: true },
    take: BATCH_SIZE,
  });

  let expired = 0;

  for (const file of files) {
    if (file.status === FileStatus.PENDING_UPLOAD) {
      // Conditional, so a confirm that lands first wins and its object is kept
      const res = await prisma.file.updateMany({
        where: { id: file.id, status: FileStatus.PENDING_UPLOAD },
        data: { status: FileStatus.FAILED, processingState: { error: 'upload_expired', objectDeleted: false } },
      });
      if (res.count === 0) continue;

      await prisma.auditLog.create({
        data: { fileId: file.id, organizationId: file.organizationId, action: 'upload_expired', actor: 'system' },
      });
      expired++;
    }

    await deleteObject(file.bucket, file.key);
    await prisma.file.update({
      where: { id: file.id },
      data: { processingState: { error: 'upload_expired', objectDeleted: true } },
    });
  }

  return expired;
}

export async function createCleanupWorker(): Promise<{ worker: Worker; queue: Queue }> {
  const queue = new Queue(QUEUE_NAMES.CLEANUP, { connection: getConnection() });
  await queue.upsertJobScheduler(CLEANUP_JOBS.EXPIRE_UPLOADS, { every: RUN_EVERY_MS });

  const worker = new Worker(
    QUEUE_NAMES.CLEANUP,
    async () => ({ expired: await expireStaleUploads() }),
    {
      connection: getConnection(),
      removeOnComplete: DEFAULT_JOB_OPTIONS.removeOnComplete,
      removeOnFail: DEFAULT_JOB_OPTIONS.removeOnFail,
    }
  );

  worker.on('completed', (job, result) => {
    console.log(`[CLEANUP] ${job.name}:`, result);
  });

  worker.on('failed', (job, error) => {
    console.error(`[CLEANUP FAILED] ${job?.name}:`, error.message);
  });

  return { worker, queue };
}
