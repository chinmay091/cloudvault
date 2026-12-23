import { Worker, Queue } from 'bullmq';
import {
  createQueue,
  getConnection,
  QUEUE_NAMES,
  CLEANUP_JOBS,
  DEFAULT_JOB_OPTIONS,
  FILE_JOBS,
  FileJobData,
  WebhookJobData,
} from '../config/queue.js';
import { prisma } from '../lib/prisma.js';
import { deleteObject } from '../lib/storage.js';
import { createDeliveries, getWebhookQueue, queueDeliveries, queueDelivery } from '../lib/webhooks.js';
import { FileStatus, Prisma, WebhookDeliveryStatus } from '../../generated/prisma/index.js';

/**
 * Cleanup Worker
 * - Expires uploads that were never confirmed
 * - Requeues confirmed files whose processing job was lost
 * - Deletes the stored objects of deleted, expired and rejected files
 * - Requeues webhook deliveries whose job was lost, and deletes old ones
 */

const GRACE_SECONDS = 5 * 60;
const BATCH_SIZE = 500;
const RUN_EVERY_MS = 15 * 60 * 1000;
const STUCK_AFTER_MS = 10 * 60 * 1000;
const MAX_REQUEUES = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DELIVERIES_MS = 30 * DAY_MS;

/** Upload URLs of files created before this can no longer be used */
function uploadCutoff(now: Date): Date {
  const uploadExpiry = parseInt(process.env.UPLOAD_URL_EXPIRY || '3600', 10);
  return new Date(now.getTime() - (uploadExpiry + GRACE_SECONDS) * 1000);
}

/**
 * Mark uploads that were never confirmed as FAILED once their upload URL has expired
 */
export async function expireStaleUploads(now = new Date()): Promise<number> {
  const files = await prisma.file.findMany({
    where: { status: FileStatus.PENDING_UPLOAD, createdAt: { lt: uploadCutoff(now) } },
    select: { id: true, organizationId: true },
    take: BATCH_SIZE,
  });

  let expired = 0;

  for (const file of files) {
    const deliveries = await prisma.$transaction(async (tx) => {
      // Conditional, so a confirm that lands first wins and its object is kept
      const res = await tx.file.updateMany({
        where: { id: file.id, status: FileStatus.PENDING_UPLOAD },
        data: { status: FileStatus.FAILED, processingState: { error: 'upload_expired', objectDeleted: false } },
      });
      if (res.count === 0) return null;

      await tx.auditLog.create({
        data: { fileId: file.id, organizationId: file.organizationId, action: 'upload_expired', actor: 'system' },
      });
      return createDeliveries(tx, file.id, 'file.failed', 'upload_expired');
    });
    if (!deliveries) continue;

    await queueDeliveries(deliveries);
    expired++;
  }

  return expired;
}

/**
 * Delete the stored objects of files marked `objectDeleted: false`.
 * A client can still upload while its URL is valid, so a file stays marked, and its object is
 * deleted again on every run, until the URL has expired.
 */
export async function deleteUnusedObjects(now = new Date()): Promise<number> {
  const cutoff = uploadCutoff(now);
  const files = await prisma.file.findMany({
    where: {
      status: { in: [FileStatus.DELETED, FileStatus.FAILED] },
      processingState: { path: ['objectDeleted'], equals: false },
    },
    select: { id: true, bucket: true, key: true, createdAt: true, processingState: true },
    orderBy: { createdAt: 'asc' },
    take: BATCH_SIZE,
  });

  let deleted = 0;

  for (const file of files) {
    try {
      await deleteObject(file.bucket, file.key);
      deleted++;
    } catch (error) {
      // One bad object must not block the others. It stays marked, so the next run tries again.
      console.error(`[CLEANUP] Could not delete the object of file ${file.id}:`, (error as Error).message);
      continue;
    }

    if (file.createdAt < cutoff) {
      await prisma.file.update({
        where: { id: file.id },
        data: { processingState: { ...(file.processingState as Prisma.JsonObject), objectDeleted: true } },
      });
    }
  }

  return deleted;
}

/**
 * Requeue confirmed files that have no live job, for example after Redis restarted without its data.
 * Gives up after MAX_REQUEUES so a file that always breaks the worker cannot loop forever.
 */
export async function requeueStuckFiles(queue: Queue<FileJobData>, now = new Date()): Promise<number> {
  const files = await prisma.file.findMany({
    where: {
      status: { in: [FileStatus.UPLOADED, FileStatus.PROCESSING] },
      updatedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) },
    },
    orderBy: { updatedAt: 'asc' },
    take: BATCH_SIZE,
  });

  let requeued = 0;

  for (const file of files) {
    const jobId = `${FILE_JOBS.PROCESS_FILE}-${file.id}`; // Must match the API
    const job = await queue.getJob(jobId);
    if (job && !(await job.isCompleted()) && !(await job.isFailed())) continue;

    const requeues = (file.processingState as { requeues?: number } | null)?.requeues ?? 0;
    // Conditional, so a file that moved on in the meantime is left alone
    const unchanged = { id: file.id, status: file.status, updatedAt: file.updatedAt };

    if (requeues >= MAX_REQUEUES) {
      const deliveries = await prisma.$transaction(async (tx) => {
        const res = await tx.file.updateMany({
          where: unchanged,
          data: { status: FileStatus.FAILED, processingState: { error: 'processing_stuck' } },
        });
        if (res.count === 0) return [];

        await tx.auditLog.create({
          data: {
            fileId: file.id,
            organizationId: file.organizationId,
            action: 'processing_failed',
            actor: 'system',
            details: { error: 'processing_stuck' },
          },
        });
        return createDeliveries(tx, file.id, 'file.failed', 'processing_failed');
      });
      await queueDeliveries(deliveries);
      continue;
    }

    const res = await prisma.file.updateMany({
      where: unchanged,
      data: { processingState: { requeues: requeues + 1 } },
    });
    if (res.count === 0) continue;

    // A finished job with the same id would make add() do nothing
    await job?.remove();
    await queue.add(
      FILE_JOBS.PROCESS_FILE,
      { fileId: file.id, organizationId: file.organizationId, key: file.key, bucket: file.bucket, mimeType: file.mimeType },
      { jobId }
    );
    requeued++;
  }

  return requeued;
}

/**
 * Requeue pending deliveries that have no live job. Gives up a day after the event.
 */
export async function requeueLostDeliveries(queue: Queue<WebhookJobData>, now = new Date()): Promise<number> {
  await prisma.webhookDelivery.updateMany({
    where: { status: WebhookDeliveryStatus.PENDING, createdAt: { lt: new Date(now.getTime() - DAY_MS) } },
    data: { status: WebhookDeliveryStatus.FAILED },
  });

  const pending = await prisma.webhookDelivery.findMany({
    where: { status: WebhookDeliveryStatus.PENDING, updatedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
    select: { id: true },
    orderBy: { updatedAt: 'asc' },
    take: BATCH_SIZE,
  });

  let requeued = 0;
  for (const { id } of pending) {
    // Finished jobs are removed at once, so any job found is still waiting for its turn
    if (await queue.getJob(id)) continue;
    await queueDelivery(id);
    requeued++;
  }
  return requeued;
}

/** Deliveries hold a copy of the file's details, so they are not kept forever */
export async function deleteOldDeliveries(now = new Date()): Promise<number> {
  const { count } = await prisma.webhookDelivery.deleteMany({
    where: { createdAt: { lt: new Date(now.getTime() - KEEP_DELIVERIES_MS) } },
  });
  return count;
}

export async function createCleanupWorker(): Promise<{ worker: Worker; queue: Queue; fileQueue: Queue<FileJobData> }> {
  const queue = new Queue(QUEUE_NAMES.CLEANUP, { connection: getConnection() });
  const fileQueue: Queue<FileJobData> = createQueue(QUEUE_NAMES.FILE_PROCESSING);

  const schedule = () => queue.upsertJobScheduler(CLEANUP_JOBS.EXPIRE_UPLOADS, { every: RUN_EVERY_MS });
  await schedule();
  // The schedule lives in Redis too, so put it back after a reconnect in case Redis lost its data
  getConnection().on('ready', () => {
    schedule().catch((error) => console.error('[CLEANUP] Could not restore the schedule:', error.message));
  });

  const worker = new Worker(
    QUEUE_NAMES.CLEANUP,
    async () => ({
      expired: await expireStaleUploads(),
      requeued: await requeueStuckFiles(fileQueue),
      deliveriesRequeued: await requeueLostDeliveries(getWebhookQueue()),
      deliveriesDeleted: await deleteOldDeliveries(),
      objectsDeleted: await deleteUnusedObjects(),
    }),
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

  return { worker, queue, fileQueue };
}
