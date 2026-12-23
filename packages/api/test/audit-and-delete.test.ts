import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { api, createTenant, createKey, uploadFile } from './helpers.js';

let tenant: { orgId: string; key: string };

const auditLogs = (query = '', key = tenant.key) =>
  api().get(`/api/v1/admin/audit-logs${query}`).set('X-API-Key', key);

beforeAll(async () => {
  tenant = await createTenant('audit');
});

describe('audit logs', () => {
  it('show who did what to a file and from where, newest first', async () => {
    const fileId = await uploadFile(tenant.key);
    await api()
      .get(`/api/v1/files/${fileId}`)
      .set({ 'X-API-Key': tenant.key, 'User-Agent': 'audit-test/1.0', 'X-Forwarded-For': '203.0.113.7' });

    const res = await auditLogs(`?fileId=${fileId}`);

    expect(res.status).toBe(200);
    expect(res.body.data.map((l: { action: string }) => l.action)).toEqual(['accessed', 'uploaded', 'upload_requested']);
    const [key] = await prisma.apiKey.findMany({ where: { organizationId: tenant.orgId } });
    expect(res.body.data[0]).toMatchObject({ fileId, actor: key.id, userAgent: 'audit-test/1.0', ipAddress: '203.0.113.7' });
  });

  it('ignore an IP address the client made up', async () => {
    const fileId = await uploadFile(tenant.key);
    // The one trusted proxy appends the real address after whatever the client sent
    await api()
      .get(`/api/v1/files/${fileId}`)
      .set({ 'X-API-Key': tenant.key, 'X-Forwarded-For': '1.2.3.4, 203.0.113.7' });

    const res = await auditLogs(`?fileId=${fileId}&action=accessed`);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].ipAddress).toBe('203.0.113.7');
  });

  it('record API keys being created and revoked, without the key itself', async () => {
    const created = await api()
      .post('/api/v1/admin/api-keys')
      .set('X-API-Key', tenant.key)
      .send({ name: 'short-lived', permissions: ['read'] });
    await api().delete(`/api/v1/admin/api-keys/${created.body.apiKey.id}`).set('X-API-Key', tenant.key);

    const made = await auditLogs('?action=api_key_created');
    const revoked = await auditLogs('?action=api_key_revoked');
    expect(made.body.data[0].details).toEqual({ apiKeyId: created.body.apiKey.id, name: 'short-lived', permissions: ['read'] });
    expect(revoked.body.data[0].details).toEqual({ apiKeyId: created.body.apiKey.id, name: 'short-lived' });
    expect(JSON.stringify([made.body, revoked.body])).not.toContain(created.body.apiKey.key);
  });

  it('are paginated', async () => {
    const all = await auditLogs('?pageSize=100');
    const second = await auditLogs('?page=2&pageSize=2');
    expect(second.body.data).toEqual(all.body.data.slice(2, 4));
    expect(second.body.pagination).toMatchObject({ page: 2, pageSize: 2, totalItems: all.body.data.length });
    expect((await auditLogs('?pageSize=101')).status).toBe(400);
  });

  it('need the admin permission', async () => {
    const reader = await createKey(tenant.orgId, ['upload', 'read', 'delete']);
    expect((await auditLogs('', reader)).status).toBe(403);
  });
});

describe('files', () => {
  it('can only be downloaded after passing the checks', async () => {
    const fileId = await uploadFile(tenant.key);
    const download = () => api().get(`/api/v1/files/${fileId}/download-url`).set('X-API-Key', tenant.key);

    for (const status of ['UPLOADED', 'PROCESSING', 'FAILED'] as const) {
      await prisma.file.update({ where: { id: fileId }, data: { status } });
      const res = await download();
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_STATE');
    }

    await prisma.file.update({ where: { id: fileId }, data: { status: 'PROCESSED' } });
    expect((await download()).status).toBe(200);
  });

  it('are marked for object deletion when deleted, and the audit log stays readable', async () => {
    const fileId = await uploadFile(tenant.key);
    const res = await api().delete(`/api/v1/files/${fileId}`).set('X-API-Key', tenant.key);
    expect(res.status).toBe(204);

    const file = await prisma.file.findUniqueOrThrow({ where: { id: fileId } });
    expect(file.status).toBe('DELETED');
    expect(file.processingState).toEqual({ objectDeleted: false });
    expect((await auditLogs(`?fileId=${fileId}`)).body.data[0].action).toBe('deleted');
  });
});
