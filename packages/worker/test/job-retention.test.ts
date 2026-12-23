import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Queue, Worker } from 'bullmq';
import { prisma } from '../src/lib/prisma.js';
import { createFileProcessingWorker } from '../src/workers/file.worker.js';
import { createCleanupWorker } from '../src/workers/cleanup.worker.js';
import { closeWebhookQueue } from '../src/lib/webhooks.js';
import { closeConnection, CLEANUP_JOBS, FILE_JOBS, QUEUE_NAMES } from '../src/config/queue.js';

// Finished jobs must not pile up: production Redis is small and rejects writes when full.
// These run the real workers on the real queue names.

const KEEP_COMPLETED = 100;
const KEEP_FAILED = 500;
const EXTRA = 20;
const connection = { url: process.env.REDIS_URL };

const add = (queue: Queue, name: string, count: number) =>
  queue.addBulk(
    Array.from({ length: count }, (_, i) => ({
      name,
      data: { fileId: `no-such-file-${i}`, organizationId: 'none', key: 'none', bucket: 'none', mimeType: 'text/plain' },
    }))
  );

/** Resolves once the worker has finished `count` jobs with the given outcome */
const finished = (worker: Worker, outcome: 'completed' | 'failed', count: number) =>
  new Promise<void>((resolve) => {
    let seen = 0;
    const onDone = () => {
      if (++seen === count) resolve();
    };
    if (outcome === 'completed') worker.on('completed', onDone);
    else worker.on('failed', onDone);
  });

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterAll(async () => {
  vi.restoreAllMocks();
  await closeWebhookQueue();
  await closeConnection();
  await prisma.$disconnect();
});

describe('file-processing queue', () => {
  let queue: Queue;
  let worker: Worker;

  beforeAll(async () => {
    queue = new Queue(QUEUE_NAMES.FILE_PROCESSING, { connection });
    await queue.obliterate({ force: true });
    worker = createFileProcessingWorker();
  });

  afterAll(async () => {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('keeps only the most recent completed jobs', async () => {
    const done = finished(worker, 'completed', KEEP_COMPLETED + EXTRA);
    await add(queue, FILE_JOBS.PROCESS_FILE, KEEP_COMPLETED + EXTRA);
    await done;

    expect(await queue.getCompletedCount()).toBe(KEEP_COMPLETED);
  });

  it('keeps only the most recent failed jobs', async () => {
    const done = finished(worker, 'failed', KEEP_FAILED + EXTRA);
    await add(queue, 'unknown-job-type', KEEP_FAILED + EXTRA);
    await done;

    expect(await queue.getFailedCount()).toBe(KEEP_FAILED);
  });
});

describe('cleanup queue', () => {
  let queue: Queue;
  let fileQueue: Queue;
  let worker: Worker;

  beforeAll(async () => {
    const existing = new Queue(QUEUE_NAMES.CLEANUP, { connection });
    await existing.obliterate({ force: true });
    await existing.close();
    ({ queue, fileQueue, worker } = await createCleanupWorker());
  });

  afterAll(async () => {
    await worker.close();
    await queue.obliterate({ force: true });
    await Promise.all([queue.close(), fileQueue.close()]);
  });

  it('keeps only the most recent completed jobs', async () => {
    const done = finished(worker, 'completed', KEEP_COMPLETED + EXTRA);
    await add(queue, CLEANUP_JOBS.EXPIRE_UPLOADS, KEEP_COMPLETED + EXTRA);
    await done;

    expect(await queue.getCompletedCount()).toBe(KEEP_COMPLETED);
  });

  it('keeps only the most recent failed jobs', async () => {
    vi.spyOn(prisma.file, 'findMany').mockRejectedValue(new Error('database down'));
    const done = finished(worker, 'failed', KEEP_FAILED + EXTRA);
    await add(queue, CLEANUP_JOBS.EXPIRE_UPLOADS, KEEP_FAILED + EXTRA);
    await done;

    expect(await queue.getFailedCount()).toBe(KEEP_FAILED);
  });
});
