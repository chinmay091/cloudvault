import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Job, Queue, QueueEvents, UnrecoverableError, Worker } from 'bullmq';
import { S3Client, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { prisma } from '../src/lib/prisma.js';
import { processFile } from '../src/workers/file.worker.js';
import { expireStaleUploads } from '../src/workers/cleanup.worker.js';
import { FileJobData } from '../src/config/queue.js';

const bucket = process.env.S3_BUCKET!;
const s3 = new S3Client({ region: process.env.AWS_REGION, endpoint: process.env.S3_ENDPOINT, forcePathStyle: true });
let orgId: string;

async function makeFile(opts: { status: string; content?: string; declaredSize?: number; createdAt?: Date }) {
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
      mimeType: 'text/plain',
      size: BigInt(opts.declaredSize ?? Buffer.byteLength(opts.content ?? '')),
      status: opts.status as never,
      ...(opts.createdAt && { createdAt: opts.createdAt }),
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

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const auditCount = (fileId: string, action: string) => prisma.auditLog.count({ where: { fileId, action } });

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `worker-test-${Date.now()}` } })).id;
});

afterAll(async () => {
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
  const longAgo = () => new Date(Date.now() - 3 * 60 * 60 * 1000);

  it('expires stale pending uploads and deletes their objects', async () => {
    const stale = await makeFile({ status: 'PENDING_UPLOAD', content: 'uploaded, never confirmed', createdAt: longAgo() });
    const fresh = await makeFile({ status: 'PENDING_UPLOAD', content: 'still uploading' });
    const confirmed = await makeFile({ status: 'UPLOADED', content: 'confirmed late', createdAt: longAgo() });

    await expireStaleUploads();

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
    const first = await prisma.file.findUniqueOrThrow({ where: { id: stale.id } });

    await expireStaleUploads();

    expect(await prisma.file.findUniqueOrThrow({ where: { id: stale.id } })).toEqual(first);
    expect(await auditCount(stale.id, 'upload_expired')).toBe(1);
  });

  it('finishes deleting the object if an earlier run failed after expiring the record', async () => {
    const file = await makeFile({ status: 'FAILED', content: 'left behind' });
    await prisma.file.update({
      where: { id: file.id },
      data: { processingState: { error: 'upload_expired', objectDeleted: false } },
    });

    await expireStaleUploads();

    expect(await objectExists(file.key)).toBe(false);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).processingState)
      .toEqual({ error: 'upload_expired', objectDeleted: true });
  });
});
