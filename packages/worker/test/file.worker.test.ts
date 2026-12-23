import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Job, Queue, QueueEvents, UnrecoverableError, Worker } from 'bullmq';
import { S3Client, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { prisma } from '../src/lib/prisma.js';
import { processFile } from '../src/workers/file.worker.js';
import { createCleanupWorker, deleteUnusedObjects, expireStaleUploads, requeueStuckFiles } from '../src/workers/cleanup.worker.js';
import { closeWebhookQueue } from '../src/lib/webhooks.js';
import { pdf } from './fixtures.js';
import { closeConnection, CLEANUP_JOBS, FileJobData, getConnection } from '../src/config/queue.js';

const bucket = process.env.S3_BUCKET!;
const s3 = new S3Client({ region: process.env.AWS_REGION, endpoint: process.env.S3_ENDPOINT, forcePathStyle: true });
let orgId: string;

async function makeFile(opts: {
  status: string;
  content?: string | Buffer;
  mimeType?: string;
  declaredSize?: number;
  createdAt?: Date;
  updatedAt?: Date;
  processingState?: object;
}) {
  const key = `${orgId}/${crypto.randomUUID()}/test.txt`;
  if (opts.content !== undefined) {
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: opts.content }));
  }
  const file = await prisma.file.create({
    data: {
      organizationId: orgId,
      bucket,
      key,
      originalName: 'test.txt',
      mimeType: opts.mimeType ?? 'text/plain',
      size: BigInt(opts.declaredSize ?? Buffer.byteLength(opts.content ?? '')),
      status: opts.status as never,
      createdAt: opts.createdAt,
      updatedAt: opts.updatedAt,
      processingState: opts.processingState,
    },
  });
  return file;
}

function fakeJob(file: { id: string; key: string; bucket: string }, attemptsMade = 0, organizationId = orgId) {
  const data: FileJobData = { fileId: file.id, organizationId, key: file.key, bucket: file.bucket, mimeType: 'text/plain' };
  return { data, attemptsMade, opts: { attempts: 3 } } as unknown as Job<FileJobData>;
}

async function objectExists(key: string) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

const longAgo = () => new Date(Date.now() - 3 * 60 * 60 * 1000);
const load = (id: string) => prisma.file.findUniqueOrThrow({ where: { id } });
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const auditCount = (fileId: string, action: string) => prisma.auditLog.count({ where: { fileId, action } });

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `worker-test-${Date.now()}` } })).id;
});

afterAll(async () => {
  await closeWebhookQueue();
  await closeConnection();
  await prisma.$disconnect();
});

describe('processFile', () => {
  it('stores the real SHA-256 and marks the file PROCESSED', async () => {
    const content = 'real bytes for hashing';
    const file = await makeFile({ status: 'UPLOADED', content });

    const result = await processFile(fakeJob(file));

    expect(result).toEqual({ skipped: false, checksum: sha256(content), bytes: Buffer.byteLength(content) });
    const after = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });
    expect(after.status).toBe('PROCESSED');
    expect(after.checksum).toBe(sha256(content));
    expect(await auditCount(file.id, 'processed')).toBe(1);
  });

  it('stores extracted metadata and searchable text', async () => {
    const content = pdf(['Turbines were inspected'], { title: 'Report' });
    const file = await makeFile({ status: 'UPLOADED', content, mimeType: 'application/pdf' });

    await processFile(fakeJob(file));

    expect((await load(file.id)).extractedMetadata).toEqual({ pageCount: 1, title: 'Report', author: null });
    const rows = await prisma.$queryRaw<{ text: string; hit: boolean }[]>`
      SELECT "text", "tsv" @@ to_tsquery('english', 'inspect & report') AS hit FROM "FileText" WHERE "fileId" = ${file.id}`;
    expect(rows).toEqual([{ text: 'Report\nTurbines were inspected', hit: true }]);
  });

  it('a file that cannot be read is still PROCESSED, with a note', async () => {
    const file = await makeFile({ status: 'UPLOADED', content: '%PDF-1.7 damaged', mimeType: 'application/pdf' });
    await processFile(fakeJob(file));
    expect(await load(file.id)).toMatchObject({ status: 'PROCESSED', extractedMetadata: { error: 'unreadable' } });
    expect(await prisma.fileText.count({ where: { fileId: file.id } })).toBe(0);
  });

  it('re-running a finished job changes nothing', async () => {
    const file = await makeFile({ status: 'UPLOADED', content: 'run me twice' });
    await processFile(fakeJob(file));
    const first = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });

    const again = await processFile(fakeJob(file));

    expect(again).toEqual({ skipped: true, status: 'PROCESSED' });
    const second = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });
    expect(second).toEqual(first);
    expect(await auditCount(file.id, 'processed')).toBe(1);
  });

  it('two concurrent runs write one result and one audit entry', async () => {
    const content = 'concurrent';
    const file = await makeFile({ status: 'UPLOADED', content });

    await Promise.all([processFile(fakeJob(file)), processFile(fakeJob(file))]);

    const after = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });
    expect(after.status).toBe('PROCESSED');
    expect(after.checksum).toBe(sha256(content));
    expect(await auditCount(file.id, 'processed')).toBe(1);
  });

  it('a retry after a crash mid-processing completes the file', async () => {
    const content = 'crashed once';
    const file = await makeFile({ status: 'PROCESSING', content });

    await processFile(fakeJob(file, 1));

    const after = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });
    expect(after.status).toBe('PROCESSED');
    expect(after.checksum).toBe(sha256(content));
  });

  it('size mismatch fails the file without retrying', async () => {
    const file = await makeFile({ status: 'UPLOADED', content: 'short', declaredSize: 999 });

    await expect(processFile(fakeJob(file))).rejects.toBeInstanceOf(UnrecoverableError);

    const after = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });
    expect(after.status).toBe('FAILED');
    expect(after.checksum).toBeNull();
    expect(await auditCount(file.id, 'processing_failed')).toBe(1);
  });

  it('missing object: retries stay PROCESSING, last attempt marks FAILED once', async () => {
    const file = await makeFile({ status: 'UPLOADED', declaredSize: 10 });

    await expect(processFile(fakeJob(file, 0))).rejects.toThrow();
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).status).toBe('PROCESSING');

    await expect(processFile(fakeJob(file, 2))).rejects.toThrow();
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).status).toBe('FAILED');

    await processFile(fakeJob(file, 2));
    expect(await auditCount(file.id, 'processing_failed')).toBe(1);
  });

  it('skips deleted files and leaves them deleted', async () => {
    const file = await makeFile({ status: 'DELETED', content: 'gone' });

    expect(await processFile(fakeJob(file))).toEqual({ skipped: true, status: 'DELETED' });
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).status).toBe('DELETED');
  });

  it('a job naming another tenant does not touch the file', async () => {
    const file = await makeFile({ status: 'UPLOADED', content: 'not yours' });
    const other = await prisma.organization.create({ data: { name: `other-${Date.now()}` } });

    expect(await processFile(fakeJob(file, 0, other.id))).toEqual({ skipped: true, status: 'MISSING' });
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).status).toBe('UPLOADED');
  });
});

describe('through BullMQ', () => {
  const queueName = `file-processing-test-${Date.now()}`;
  const connection = { url: process.env.REDIS_URL };
  let queue: Queue<FileJobData>;
  let events: QueueEvents;
  let worker: Worker<FileJobData>;

  beforeAll(async () => {
    queue = new Queue<FileJobData>(queueName, { connection });
    events = new QueueEvents(queueName, { connection });
    worker = new Worker<FileJobData>(queueName, processFile, { connection, concurrency: 5 });
    await events.waitUntilReady();
  });

  afterAll(async () => {
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('re-running a completed job does not duplicate or corrupt data', async () => {
    const content = 'bullmq rerun';
    const file = await makeFile({ status: 'UPLOADED', content });

    const job = await queue.add('process-file', fakeJob(file).data, { jobId: `process-file-${file.id}` });
    await job.waitUntilFinished(events);
    const first = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });

    await job.retry('completed');
    const rerun = await Job.fromId<FileJobData>(queue, job.id!);
    const result = await rerun!.waitUntilFinished(events);

    expect(result).toEqual({ skipped: true, status: 'PROCESSED' });
    expect(await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).toEqual(first);
    expect(first.checksum).toBe(sha256(content));
    expect(await auditCount(file.id, 'processed')).toBe(1);
  });
});

describe('expireStaleUploads', () => {
  it('expires stale pending uploads and deletes their objects', async () => {
    const stale = await makeFile({ status: 'PENDING_UPLOAD', content: 'uploaded, never confirmed', createdAt: longAgo() });
    const fresh = await makeFile({ status: 'PENDING_UPLOAD', content: 'still uploading' });
    const confirmed = await makeFile({ status: 'UPLOADED', content: 'confirmed late', createdAt: longAgo() });

    await expireStaleUploads();
    await deleteUnusedObjects();

    const after = await prisma.file.findUniqueOrThrow({ where: { id: stale.id } });
    expect(after.status).toBe('FAILED');
    expect(after.processingState).toEqual({ error: 'upload_expired', objectDeleted: true });
    expect(await objectExists(stale.key)).toBe(false);
    expect(await auditCount(stale.id, 'upload_expired')).toBe(1);

    expect((await prisma.file.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe('PENDING_UPLOAD');
    expect(await objectExists(fresh.key)).toBe(true);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: confirmed.id } })).status).toBe('UPLOADED');
    expect(await objectExists(confirmed.key)).toBe(true);
  });

  it('running again changes nothing', async () => {
    const stale = await makeFile({ status: 'PENDING_UPLOAD', createdAt: longAgo() });
    await expireStaleUploads();
    await deleteUnusedObjects();
    const first = await prisma.file.findUniqueOrThrow({ where: { id: stale.id } });

    await expireStaleUploads();
    await deleteUnusedObjects();

    expect(await prisma.file.findUniqueOrThrow({ where: { id: stale.id } })).toEqual(first);
    expect(await auditCount(stale.id, 'upload_expired')).toBe(1);
  });

  it('finishes deleting the object if an earlier run failed after expiring the record', async () => {
    const file = await makeFile({ status: 'FAILED', content: 'left behind', createdAt: longAgo() });
    await prisma.file.update({
      where: { id: file.id },
      data: { processingState: { error: 'upload_expired', objectDeleted: false } },
    });

    await deleteUnusedObjects();

    expect(await objectExists(file.key)).toBe(false);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).processingState)
      .toEqual({ error: 'upload_expired', objectDeleted: true });
  });
});

describe('file type check', () => {
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const exe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  it.each([
    ['application/pdf', '%PDF-1.7 contents'],
    ['application/pdf', '\n\n%PDF-1.4 after stray bytes'],
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])],
    ['image/png', png],
    ['image/gif', 'GIF89a...'],
    ['image/webp', 'RIFF\x10\x00\x00\x00WEBPVP8 '],
    [xlsx, zip],
    [xlsx, ole], // password-protected
    ['application/vnd.ms-excel', ole],
    ['text/csv', 'name,city\nZoë,東京\n'],
    ['text/plain', Buffer.from('\ufeffUTF-16 text', 'utf16le')],
    ['application/json', '{"a":1}'],
  ])('accepts a real %s', async (mimeType, content) => {
    const file = await makeFile({ status: 'UPLOADED', content, mimeType });
    await processFile(fakeJob(file));
    expect((await load(file.id)).status).toBe('PROCESSED');
  });

  it.each([
    ['application/pdf', 'just text'],
    ['application/pdf', exe],
    ['image/png', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['image/webp', 'RIFF\x10\x00\x00\x00WAVEfmt '],
    [xlsx, 'a,b\n1,2'],
    ['text/csv', zip],
    ['text/plain', exe],
    ['text/plain', '%PDF-1.7 no zero bytes'],
    ['application/json', png],
  ])('rejects a fake %s and deletes its object', async (mimeType, content) => {
    const file = await makeFile({ status: 'UPLOADED', content, mimeType, createdAt: longAgo() });

    await expect(processFile(fakeJob(file))).rejects.toBeInstanceOf(UnrecoverableError);

    const after = await load(file.id);
    expect(after.status).toBe('FAILED');
    expect(after.processingState).toEqual({ error: `Type mismatch: contents are not ${mimeType}`, objectDeleted: false });
    await deleteUnusedObjects();
    expect(await objectExists(file.key)).toBe(false);
  });

  it('works when the file arrives in more than one chunk', async () => {
    const content = `%PDF-1.7 ${'x'.repeat(1024 * 1024)}`;
    const file = await makeFile({ status: 'UPLOADED', content, mimeType: 'application/pdf' });
    await processFile(fakeJob(file));
    expect((await load(file.id)).checksum).toBe(sha256(content));
  });
});

describe('deleteUnusedObjects', () => {
  it('deletes the object of a deleted file and keeps other files', async () => {
    const deleted = await makeFile({
      status: 'DELETED', content: 'delete me', createdAt: longAgo(), processingState: { objectDeleted: false },
    });
    const kept = await makeFile({ status: 'PROCESSED', content: 'keep me', createdAt: longAgo() });

    await deleteUnusedObjects();

    expect(await objectExists(deleted.key)).toBe(false);
    expect((await load(deleted.id)).processingState).toEqual({ objectDeleted: true });
    expect(await objectExists(kept.key)).toBe(true);
  });

  it('carries on when one object cannot be deleted', async () => {
    const marked = { status: 'DELETED', content: 'x', processingState: { objectDeleted: false } };
    const broken = await makeFile({ ...marked, createdAt: new Date(0) }); // The oldest, so it comes first
    await prisma.file.update({ where: { id: broken.id }, data: { bucket: 'no-such-bucket' } });
    const next = await makeFile({ ...marked, createdAt: longAgo() });

    await deleteUnusedObjects();

    expect(await objectExists(next.key)).toBe(false);
    expect((await load(next.id)).processingState).toEqual({ objectDeleted: true });
    expect((await load(broken.id)).processingState).toEqual({ objectDeleted: false }); // Tried again next time
    await prisma.file.delete({ where: { id: broken.id } });
  });

  it('deletes again if the client re-uploads while the upload URL is still valid', async () => {
    const file = await makeFile({ status: 'DELETED', content: 'first', processingState: { objectDeleted: false } });
    await deleteUnusedObjects();
    expect(await objectExists(file.key)).toBe(false);

    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: file.key, Body: 'again' }));
    await deleteUnusedObjects(new Date(Date.now() + 2 * 60 * 60 * 1000));

    expect(await objectExists(file.key)).toBe(false);
    expect((await load(file.id)).processingState).toEqual({ objectDeleted: true });
  });

  it('keeps the object when processing failed for a reason that is not the file itself', async () => {
    const file = await makeFile({ status: 'UPLOADED', content: 'innocent', createdAt: longAgo() });
    await prisma.file.update({ where: { id: file.id }, data: { bucket: 'no-such-bucket' } });

    await expect(processFile(fakeJob(file, 2))).rejects.toThrow();
    expect((await load(file.id)).status).toBe('FAILED');
    await deleteUnusedObjects();

    expect(await objectExists(file.key)).toBe(true);
  });
});

describe('requeueStuckFiles', () => {
  let queue: Queue<FileJobData>;
  const jobId = (file: { id: string }) => `process-file-${file.id}`;

  beforeAll(async () => {
    // Files left behind by earlier runs would be requeued too
    await prisma.file.deleteMany({ where: { status: { in: ['UPLOADED', 'PROCESSING'] } } });
    queue = new Queue<FileJobData>(`requeue-test-${Date.now()}`, { connection: { url: process.env.REDIS_URL } });
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('requeues files whose job was lost, and the worker then finishes them', async () => {
    const uploaded = await makeFile({ status: 'UPLOADED', content: 'lost 1', updatedAt: longAgo() });
    const processing = await makeFile({ status: 'PROCESSING', content: 'lost 2', updatedAt: longAgo() });
    const recent = await makeFile({ status: 'UPLOADED', content: 'just confirmed' });

    expect(await requeueStuckFiles(queue)).toBe(2);
    expect(await queue.getJob(jobId(recent))).toBeUndefined();

    for (const file of [uploaded, processing]) {
      const job = await queue.getJob(jobId(file));
      await processFile(job!);
      expect((await load(file.id)).status).toBe('PROCESSED');
    }
  });

  it('leaves files alone while their job is still queued', async () => {
    const file = await makeFile({ status: 'UPLOADED', content: 'long queue', updatedAt: longAgo() });
    await queue.add('process-file', fakeJob(file).data, { jobId: jobId(file) });

    expect(await requeueStuckFiles(queue)).toBe(0);
    expect((await load(file.id)).processingState).toBeNull();
    await prisma.file.delete({ where: { id: file.id } });
  });

  it('replaces a finished job that still holds the same id', async () => {
    const name = `requeue-finished-${Date.now()}`;
    const connection = { url: process.env.REDIS_URL };
    const finishedQueue = new Queue<FileJobData>(name, { connection });
    const events = new QueueEvents(name, { connection });
    await events.waitUntilReady();
    const file = await makeFile({ status: 'UPLOADED', content: 'confirmed twice', updatedAt: longAgo() });
    const old = await finishedQueue.add('process-file', fakeJob(file).data, { jobId: jobId(file) });
    const worker = new Worker(name, async () => 'done', { connection });
    await old.waitUntilFinished(events);
    await worker.close();

    expect(await requeueStuckFiles(finishedQueue)).toBe(1);
    expect(await finishedQueue.getWaitingCount()).toBe(1);

    await events.close();
    await finishedQueue.obliterate({ force: true });
    await finishedQueue.close();
    await prisma.file.delete({ where: { id: file.id } });
  });

  it('gives up after 3 requeues', async () => {
    const file = await makeFile({
      status: 'PROCESSING', content: 'always crashes', updatedAt: longAgo(), processingState: { requeues: 3 },
    });

    expect(await requeueStuckFiles(queue)).toBe(0);

    const after = await load(file.id);
    expect(after.status).toBe('FAILED');
    expect(after.processingState).toEqual({ error: 'processing_stuck' });
    expect(await auditCount(file.id, 'processing_failed')).toBe(1);
    expect(await objectExists(file.key)).toBe(true);
  });
});

describe('cleanup schedule', () => {
  it('comes back when Redis reconnects without its data', async () => {
    const { worker, queue, fileQueue } = await createCleanupWorker();
    const scheduled = async () => (await queue.getJobSchedulers()).map((s) => s.key);
    expect(await scheduled()).toEqual([CLEANUP_JOBS.EXPIRE_UPLOADS]);

    await worker.close();
    await queue.obliterate({ force: true });
    await queue.removeJobScheduler(CLEANUP_JOBS.EXPIRE_UPLOADS);
    expect(await scheduled()).toEqual([]);

    getConnection().disconnect(true);

    await vi.waitFor(async () => expect(await scheduled()).toEqual([CLEANUP_JOBS.EXPIRE_UPLOADS]), { timeout: 10_000 });
    expect(await queue.getDelayedCount() + await queue.getWaitingCount()).toBe(1);

    await queue.obliterate({ force: true });
    await Promise.all([queue.close(), fileQueue.close()]);
  });
});
