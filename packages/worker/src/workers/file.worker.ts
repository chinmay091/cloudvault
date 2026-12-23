import { Worker, Job, UnrecoverableError } from 'bullmq';
import {
  getConnection,
  QUEUE_NAMES,
  FILE_JOBS,
  DEFAULT_JOB_OPTIONS,
  FileJobData,
} from '../config/queue.js';
import { prisma } from '../lib/prisma.js';
import { hashObject } from '../lib/storage.js';
import { matchesContentType } from '../lib/file-type.js';
import { FileStatus } from '../../generated/prisma/index.js';

/**
 * File Processing Worker
 * Reads the uploaded object, verifies its size and type, stores its SHA-256 and marks the file PROCESSED.
 *
 * Safe to re-run: every status change is a conditional update
 * (UPLOADED -> PROCESSING -> PROCESSED | FAILED), so a repeated or concurrent run
 * writes the same checksum and adds no second audit entry.
 */

export type ProcessResult =
  | { skipped: true; status: string }
  | { skipped: false; checksum: string; bytes: number };

export async function processFile(job: Job<FileJobData>): Promise<ProcessResult> {
  const { fileId, organizationId, correlationId } = job.data;

  // Claim the file. A retry after a crash finds it already PROCESSING.
  await prisma.file.updateMany({
    where: { id: fileId, organizationId, status: FileStatus.UPLOADED },
    data: { status: FileStatus.PROCESSING },
  });

  const file = await prisma.file.findFirst({ where: { id: fileId, organizationId } });
  if (!file || file.status !== FileStatus.PROCESSING) {
    // Already processed, deleted, expired, or not confirmed: nothing to do
    return { skipped: true, status: file?.status ?? 'MISSING' };
  }

  try {
    const { checksum, bytes, head } = await hashObject(file.bucket, file.key);

    if (BigInt(bytes) !== file.size) {
      throw new UnrecoverableError(`Size mismatch: declared ${file.size} bytes, stored ${bytes} bytes`);
    }

    if (!matchesContentType(head, file.mimeType)) {
      throw new UnrecoverableError(`Type mismatch: contents are not ${file.mimeType}`);
    }

    const done = await prisma.file.updateMany({
      where: { id: fileId, organizationId, status: FileStatus.PROCESSING },
      data: {
        status: FileStatus.PROCESSED,
        checksum,
        processingState: { processedAt: new Date().toISOString(), storedBytes: bytes },
      },
    });

    if (done.count === 1) {
      await prisma.auditLog.create({
        data: { fileId, organizationId, action: 'processed', actor: 'system', correlationId, details: { checksum } },
      });
    }

    return { skipped: false, checksum, bytes };
  } catch (error) {
    const lastAttempt =
      error instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

    if (lastAttempt) {
      const message = (error as Error).message;
      // A rejected file is never usable, so let the cleanup worker delete its object.
      // After other errors, such as storage being down, the object is kept.
      const rejected = error instanceof UnrecoverableError;
      const failed = await prisma.file.updateMany({
        where: { id: fileId, organizationId, status: FileStatus.PROCESSING },
        data: { status: FileStatus.FAILED, processingState: { error: message, ...(rejected && { objectDeleted: false }) } },
      });

      if (failed.count === 1) {
        await prisma.auditLog.create({
          data: { fileId, organizationId, action: 'processing_failed', actor: 'system', correlationId, details: { error: message } },
        });
      }
    }

    throw error;
  }
}

// Process a file job based on its type
async function processFileJob(job: Job<FileJobData>): Promise<unknown> {
  console.log(`[WORKER] Processing job: ${job.name} for file: ${job.data.fileId}`);

  switch (job.name) {
    case FILE_JOBS.PROCESS_FILE:
      return processFile(job);

    default:
      throw new Error(`Unknown job type: ${job.name}`);
  }
}

// Create and start the file processing worker
export function createFileProcessingWorker(): Worker<FileJobData> {
  const worker = new Worker<FileJobData>(
    QUEUE_NAMES.FILE_PROCESSING,
    processFileJob,
    {
      connection: getConnection(),
      concurrency: 5, // Process 5 jobs at a time
      removeOnComplete: DEFAULT_JOB_OPTIONS.removeOnComplete,
      removeOnFail: DEFAULT_JOB_OPTIONS.removeOnFail,
    }
  );

  // Event handlers
  worker.on('completed', (job, result) => {
    console.log(`[COMPLETED] Job ${job.name} for file ${job.data.fileId}:`, result);
  });

  worker.on('failed', (job, error) => {
    console.error(`[FAILED] Job ${job?.name} for file ${job?.data.fileId}:`, error.message);
  });

  worker.on('error', (error) => {
    console.error('[WORKER ERROR]:', error);
  });

  return worker;
}
