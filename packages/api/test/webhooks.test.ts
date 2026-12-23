import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { api, createTenant, createKey } from './helpers.js';

let a: { orgId: string; key: string };
let b: { orgId: string; key: string };

const create = (url: string, key = a.key) => api().post('/api/v1/webhooks').set('X-API-Key', key).send({ url });

beforeAll(async () => {
  a = await createTenant('webhooks-a');
  b = await createTenant('webhooks-b');
});

describe('webhooks', () => {
  it('show the secret once, and are logged', async () => {
    const res = await create('https://example.com/hook');
    expect(res.status).toBe(201);
    expect(res.body.data.secret).toMatch(/^whsec_[0-9a-f]{64}$/);

    const list = await api().get('/api/v1/webhooks').set('X-API-Key', a.key);
    expect(list.body.data.map((w: { id: string }) => w.id)).toContain(res.body.data.id);
    expect(JSON.stringify(list.body)).not.toContain('whsec_');

    const log = await prisma.auditLog.findFirst({ where: { organizationId: a.orgId, action: 'webhook_created' } });
    expect(log!.details).toEqual({ webhookId: res.body.data.id });
  });

  it.each(['http://example.com', 'https://user:pass@example.com', 'ftp://example.com', 'nonsense', ''])(
    'reject the URL "%s"',
    async (url) => expect((await create(url)).status).toBe(400)
  );

  it('list what was sent, and can be deleted', async () => {
    const { id } = (await create('https://example.com/log')).body.data;
    await prisma.webhookDelivery.create({ data: { endpointId: id, event: 'file.processed', payload: {}, status: 'DELIVERED' } });
    await prisma.webhookDelivery.create({ data: { endpointId: id, event: 'file.failed', payload: {} } });
    const list = (query = '') => api().get(`/api/v1/webhooks/${id}/deliveries${query}`).set('X-API-Key', a.key);

    expect((await list()).body.pagination.totalItems).toBe(2);
    expect((await list('?status=PENDING')).body.data.map((d: { event: string }) => d.event)).toEqual(['file.failed']);

    expect((await api().delete(`/api/v1/webhooks/${id}`).set('X-API-Key', a.key)).status).toBe(204);
    expect((await list()).status).toBe(404);
    expect(await prisma.webhookDelivery.count({ where: { endpointId: id } })).toBe(0);
  });

  it('are invisible to other tenants', async () => {
    const { id } = (await create('https://example.com/private')).body.data;
    expect((await api().get('/api/v1/webhooks').set('X-API-Key', b.key)).body.data).toEqual([]);
    expect((await api().get(`/api/v1/webhooks/${id}/deliveries`).set('X-API-Key', b.key)).status).toBe(404);
    expect((await api().delete(`/api/v1/webhooks/${id}`).set('X-API-Key', b.key)).status).toBe(404);
    expect(await prisma.webhookEndpoint.count({ where: { id } })).toBe(1);
  });

  it('need the admin permission, and are limited to 10', async () => {
    const reader = await createKey(b.orgId, ['read', 'upload', 'delete']);
    expect((await create('https://example.com', reader)).status).toBe(403);

    for (let i = 0; i < 10; i++) expect((await create(`https://example.com/${i}`, b.key)).status).toBe(201);
    expect((await create('https://example.com/11', b.key)).body.error.code).toBe('LIMIT_REACHED');
  });
});
