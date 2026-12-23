import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { api, createTenant, requestUpload, uploadFile } from './helpers.js';

/**
 * Tenant A owns a file. Tenant B, with a full admin key, must not be able to
 * list, read, download, delete or confirm it.
 */
describe('tenant isolation', () => {
  let a: { orgId: string; key: string };
  let b: { orgId: string; key: string };
  let fileId: string;
  let pendingFileId: string;

  beforeAll(async () => {
    a = await createTenant('tenant-a');
    b = await createTenant('tenant-b');
    fileId = await uploadFile(a.key);
    pendingFileId = (await requestUpload(a.key)).fileId;
  });

  it('B cannot list A files', async () => {
    const asB = await api().get('/api/v1/files').set('X-API-Key', b.key);
    expect(asB.status).toBe(200);
    expect(asB.body.data.map((f: { id: string }) => f.id)).not.toContain(fileId);
    expect(asB.body.pagination.totalItems).toBe(0);

    const asA = await api().get('/api/v1/files').set('X-API-Key', a.key);
    expect(asA.body.data.map((f: { id: string }) => f.id)).toContain(fileId);
  });

  it('B cannot read A file metadata', async () => {
    const asB = await api().get(`/api/v1/files/${fileId}`).set('X-API-Key', b.key);
    expect(asB.status).toBe(404);

    const asA = await api().get(`/api/v1/files/${fileId}`).set('X-API-Key', a.key);
    expect(asA.status).toBe(200);
  });

  it('B cannot get a download URL for A file', async () => {
    await prisma.file.update({ where: { id: fileId }, data: { status: 'PROCESSED' } });

    const asB = await api().get(`/api/v1/files/${fileId}/download-url`).set('X-API-Key', b.key);
    expect(asB.status).toBe(404);
    expect(asB.body.downloadUrl).toBeUndefined();

    const asA = await api().get(`/api/v1/files/${fileId}/download-url`).set('X-API-Key', a.key);
    expect(asA.status).toBe(200);
  });

  it('B cannot delete A file', async () => {
    const asB = await api().delete(`/api/v1/files/${fileId}`).set('X-API-Key', b.key);
    expect(asB.status).toBe(404);

    const file = await prisma.file.findUnique({ where: { id: fileId } });
    expect(file?.status).toBe('PROCESSED');
  });

  it('B cannot confirm A pending upload', async () => {
    const asB = await api().post(`/api/v1/files/${pendingFileId}/confirm-upload`).set('X-API-Key', b.key);
    expect(asB.status).toBe(404);

    const file = await prisma.file.findUnique({ where: { id: pendingFileId } });
    expect(file?.status).toBe('PENDING_UPLOAD');
  });

  it('B cannot see or revoke A API keys', async () => {
    const keys = await api().get('/api/v1/admin/api-keys').set('X-API-Key', b.key);
    const aKeyIds = (await prisma.apiKey.findMany({ where: { organizationId: a.orgId } })).map((k) => k.id);
    expect(keys.body.data.map((k: { id: string }) => k.id)).not.toContain(aKeyIds[0]);

    const revoke = await api().delete(`/api/v1/admin/api-keys/${aKeyIds[0]}`).set('X-API-Key', b.key);
    expect(revoke.status).toBe(404);
    expect(await prisma.apiKey.count({ where: { id: aKeyIds[0] } })).toBe(1);
  });

  it('B cannot see A audit logs, even by file id', async () => {
    const asB = await api().get(`/api/v1/admin/audit-logs?fileId=${fileId}`).set('X-API-Key', b.key);
    expect(asB.status).toBe(200);
    expect(asB.body.data).toEqual([]);
    expect(asB.body.pagination.totalItems).toBe(0);

    const asA = await api().get(`/api/v1/admin/audit-logs?fileId=${fileId}`).set('X-API-Key', a.key);
    expect(asA.body.data.length).toBeGreaterThan(0);
  });

  it('B file actions write no audit entries against A', async () => {
    const bKeyIds = (await prisma.apiKey.findMany({ where: { organizationId: b.orgId } })).map((k) => k.id);
    const byB = await prisma.auditLog.count({ where: { fileId: { in: [fileId, pendingFileId] }, actor: { in: bKeyIds } } });
    expect(byB).toBe(0);
  });

  it('cross-tenant operator endpoints require the admin token', async () => {
    expect((await api().get('/health/metrics')).status).toBe(401);
    expect((await api().get('/health/metrics').set('X-API-Key', a.key)).status).toBe(401);
    expect((await api().get('/health/metrics').set('X-Admin-Token', 'test-admin-token')).status).toBe(200);

    const before = await prisma.organization.count();
    const noToken = await api().post('/api/v1/admin/organizations').send({ name: 'intruder' });
    expect(noToken.status).toBe(401);
    expect(await prisma.organization.count()).toBe(before);
  });
});
