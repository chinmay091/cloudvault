import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { api, createTenant, createKey } from './helpers.js';

let a: { orgId: string; key: string };
let b: { orgId: string; key: string };
const ids: Record<string, string> = {};

async function addFile(orgId: string, originalName: string, opts: { text?: string; tags?: string[]; status?: string } = {}) {
  const file = await prisma.file.create({
    data: {
      organizationId: orgId, bucket: process.env.S3_BUCKET!, key: `${orgId}/${originalName}`, originalName, mimeType: 'application/pdf',
      size: 1n, status: (opts.status ?? 'PROCESSED') as never, tags: opts.tags ?? [], extractedMetadata: { pageCount: 2 },
    },
  });
  if (opts.text) {
    await prisma.$executeRaw`INSERT INTO "FileText" VALUES (${file.id}, ${opts.text}, to_tsvector('english', ${opts.text}))`;
  }
  return file.id;
}

const search = (query: Record<string, string>, key = a.key) =>
  api().get('/api/v1/files/search').query(query).set('X-API-Key', key);
const found = async (query: Record<string, string>, key?: string) =>
  (await search(query, key)).body.data.map((f: { originalName: string }) => f.originalName);

beforeAll(async () => {
  a = await createTenant('search-a');
  b = await createTenant('search-b');
  ids.scan = await addFile(a.orgId, 'scan_001.pdf', { text: 'The turbines were inspected and three invoices were paid.', tags: ['finance'] });
  ids.turbine = await addFile(a.orgId, 'turbine_2024.pdf', { tags: ['Maintenance'] });
  await addFile(a.orgId, '100%_done.pdf');
  await addFile(a.orgId, 'pending.pdf', { status: 'PENDING_UPLOAD' });
  await addFile(b.orgId, 'secret.pdf', { text: 'turbine secrets of tenant B' });
});

describe('search', () => {
  it('finds contents in any word form, with a snippet and extracted metadata', async () => {
    const res = await search({ q: 'invoice' });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ id: ids.scan, extractedMetadata: { pageCount: 2 } });
    expect(res.body.data[0].snippet).toContain('three invoices were paid');
  });

  it('finds part of a name first, then contents, and never another tenant', async () => {
    expect(await found({ q: 'turbine' })).toEqual(['turbine_2024.pdf', 'scan_001.pdf']);
    expect(await found({ q: 'turbine' }, b.key)).toEqual(['secret.pdf']);
  });

  it('finds and filters by tag', async () => {
    expect(await found({ q: 'mainten' })).toEqual(['turbine_2024.pdf']);
    expect(await found({ q: 'turbine', tag: 'finance' })).toEqual(['scan_001.pdf']);
  });

  it('supports phrases and exclusions', async () => {
    expect(await found({ q: '"three invoices"' })).toEqual(['scan_001.pdf']);
    expect(await found({ q: '"invoices three"' })).toEqual([]);
    expect(await found({ q: 'invoices -paid' })).toEqual([]);
  });

  it('takes special characters literally', async () => {
    expect(await found({ q: '%' })).toEqual(['100%_done.pdf']);
    expect(await found({ q: "'; DROP TABLE \"File\"; --" })).toEqual([]);
    expect((await search({ q: 'a\0b & | ! ( :*' })).status).toBe(200);
    expect((await search({ q: '\\' })).status).toBe(200);
  });

  it('is paginated', async () => {
    const res = await search({ q: 'turbine', page: '2', pageSize: '1' });
    expect(res.body.data.map((f: { id: string }) => f.id)).toEqual([ids.scan]);
    expect(res.body.pagination).toEqual({ page: 2, pageSize: 1, totalItems: 2, totalPages: 2 });

    const beyond = await search({ q: 'turbine', page: '9' });
    expect(beyond.body).toMatchObject({ data: [], pagination: { totalItems: 2 } });
  });

  it('needs a query and the read permission', async () => {
    expect((await search({ q: '  ' })).status).toBe(400);
    expect((await search({})).status).toBe(400);
    expect((await search({ q: 'x' }, await createKey(a.orgId, ['upload']))).status).toBe(403);
  });

  it('deleting a file erases its text and extracted metadata', async () => {
    const id = await addFile(a.orgId, 'gone.pdf', { text: 'ephemeral words' });
    expect(await found({ q: 'ephemeral' })).toEqual(['gone.pdf']);

    expect((await api().delete(`/api/v1/files/${id}`).set('X-API-Key', a.key)).status).toBe(204);

    expect(await found({ q: 'ephemeral' })).toEqual([]);
    expect(await prisma.fileText.count({ where: { fileId: id } })).toBe(0);
    expect((await prisma.file.findUniqueOrThrow({ where: { id } })).extractedMetadata).toBeNull();
  });
});
