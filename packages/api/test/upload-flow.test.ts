import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Queue } from 'bullmq';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { prisma } from '../src/lib/prisma.js';
import * as storageService from '../src/services/storage.service.js';
import * as queueService from '../src/services/queue.service.js';
import { api, createTenant, createKey, requestUpload, putObject } from './helpers.js';

// Wrap the real functions so single calls can be made to fail
vi.mock('../src/services/storage.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/storage.service.js')>();
  return { ...actual, generateUploadUrl: vi.fn(actual.generateUploadUrl) };
});
vi.mock('../src/services/queue.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/queue.service.js')>();
  return { ...actual, enqueueFileProcessing: vi.fn(actual.enqueueFileProcessing) };
});

const queue = new Queue(queueService.QUEUE_NAMES.FILE_PROCESSING, {
  connection: { url: process.env.REDIS_URL },
});
const s3 = new S3Client({ region: process.env.AWS_REGION, endpoint: process.env.S3_ENDPOINT, forcePathStyle: true });

async function objectsUnder(prefix: string) {
  const res = await s3.send(new ListObjectsV2Command({ Bucket: process.env.S3_BUCKET, Prefix: prefix }));
  return res.KeyCount ?? 0;
}

async function counts(orgId?: string) {
  const where = orgId ? { organizationId: orgId } : {};
  return { files: await prisma.file.count({ where }), audits: await prisma.auditLog.count({ where }) };
}

let tenant: { orgId: string; key: string };

beforeAll(async () => {
  tenant = await createTenant('upload-flow');
});

afterAll(async () => {
  await queue.close();
});

describe('auth failures leave nothing behind', () => {
  const body = { filename: 'x.txt', contentType: 'text/plain', size: 10 };

  it('missing API key', async () => {
    const before = await counts();
    const res = await api().post('/api/v1/files/upload-url').send(body);
    expect(res.status).toBe(401);
    expect(await counts()).toEqual(before);
  });

  it('invalid API key', async () => {
    const before = await counts();
    const res = await api().post('/api/v1/files/upload-url').set('X-API-Key', 'cv_not-a-real-key').send(body);
    expect(res.status).toBe(401);
    expect(await counts()).toEqual(before);
  });

  it('key without upload permission', async () => {
    const readOnly = await createKey(tenant.orgId, ['read']);
    const before = await counts(tenant.orgId);
    const res = await api().post('/api/v1/files/upload-url').set('X-API-Key', readOnly).send(body);
    expect(res.status).toBe(403);
    expect(await counts(tenant.orgId)).toEqual(before);
  });

  it('key without upload permission cannot confirm', async () => {
    const { fileId } = await requestUpload(tenant.key);
    const readOnly = await createKey(tenant.orgId, ['read']);
    const res = await api().post(`/api/v1/files/${fileId}/confirm-upload`).set('X-API-Key', readOnly);
    expect(res.status).toBe(403);
    expect((await prisma.file.findUnique({ where: { id: fileId } }))?.status).toBe('PENDING_UPLOAD');
  });
});

describe('failed uploads leave no orphaned records or objects', () => {
  it('upload URL signing fails: no file record, no audit entry', async () => {
    vi.mocked(storageService.generateUploadUrl).mockRejectedValueOnce(new Error('signing failed'));
    const before = await counts(tenant.orgId);

    const res = await api()
      .post('/api/v1/files/upload-url')
      .set('X-API-Key', tenant.key)
      .send({ filename: 'x.txt', contentType: 'text/plain', size: 10 });

    expect(res.status).toBe(500);
    expect(await counts(tenant.orgId)).toEqual(before);
  });

  it('confirm without an uploaded object is rejected and queues nothing', async () => {
    const { fileId } = await requestUpload(tenant.key);
    const res = await api().post(`/api/v1/files/${fileId}/confirm-upload`).set('X-API-Key', tenant.key);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('UPLOAD_NOT_FOUND');
    expect((await prisma.file.findUnique({ where: { id: fileId } }))?.status).toBe('PENDING_UPLOAD');
    expect(await queue.getJob(queueService.processingJobId(fileId))).toBeUndefined();
  });

  it('queueing fails: file goes back to PENDING_UPLOAD and the confirm can be retried', async () => {
    const { fileId, uploadUrl, content } = await requestUpload(tenant.key);
    await putObject(uploadUrl, content);

    vi.mocked(queueService.enqueueFileProcessing).mockRejectedValueOnce(new Error('redis down'));
    const failed = await api().post(`/api/v1/files/${fileId}/confirm-upload`).set('X-API-Key', tenant.key);
    expect(failed.status).toBe(500);
    expect((await prisma.file.findUnique({ where: { id: fileId } }))?.status).toBe('PENDING_UPLOAD');
    expect(await prisma.auditLog.count({ where: { fileId, action: 'uploaded' } })).toBe(0);

    const retried = await api().post(`/api/v1/files/${fileId}/confirm-upload`).set('X-API-Key', tenant.key);
    expect(retried.status).toBe(200);
    expect((await prisma.file.findUnique({ where: { id: fileId } }))?.status).toBe('UPLOADED');
    expect(await queue.getJob(queueService.processingJobId(fileId))).toBeDefined();
  });

  it('the stored object lives under the tenant prefix only', async () => {
    const { fileId, uploadUrl, content } = await requestUpload(tenant.key);
    await putObject(uploadUrl, content);
    const file = await prisma.file.findUnique({ where: { id: fileId } });
    expect(file?.key.startsWith(`${tenant.orgId}/`)).toBe(true);
    expect(await objectsUnder(file!.key)).toBe(1);
  });
});

describe('confirm-upload is idempotent', () => {
  it('concurrent confirms: one succeeds, one job, one audit entry', async () => {
    const { fileId, uploadUrl, content } = await requestUpload(tenant.key);
    await putObject(uploadUrl, content);
    const enqueueCalls = vi.mocked(queueService.enqueueFileProcessing).mock.calls.length;

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        api().post(`/api/v1/files/${fileId}/confirm-upload`).set('X-API-Key', tenant.key)
      )
    );

    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200 || s === 400 || s === 409)).toHaveLength(5);
    expect(vi.mocked(queueService.enqueueFileProcessing).mock.calls.length - enqueueCalls).toBe(1);
    expect(await prisma.auditLog.count({ where: { fileId, action: 'uploaded' } })).toBe(1);
  });

  it('enqueueing the same file twice adds one job', async () => {
    const params = { fileId: `dup-${Date.now()}`, organizationId: tenant.orgId, key: 'k', bucket: 'b', mimeType: 'text/plain' };
    await queueService.enqueueFileProcessing(params);
    await queueService.enqueueFileProcessing(params);

    const jobs = await queue.getJobs(['waiting', 'prioritized', 'active', 'completed', 'failed', 'delayed']);
    expect(jobs.filter((j) => j.data.fileId === params.fileId)).toHaveLength(1);
    await queue.remove(queueService.processingJobId(params.fileId));
  });
});
