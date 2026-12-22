/**
 * Seed a benchmark tenant with N files (status PROCESSED) and write bench/.seed.json for k6.
 *
 * Usage: node bench/seed.mjs --files 10000
 * Needs: API running (for org + key creation, uses ADMIN_TOKEN), DATABASE_URL pointing at localhost.
 */
import { createRequire } from 'module';
import { writeFileSync } from 'fs';
import { parseArgs } from 'util';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('../packages/api/generated/prisma/index.js');

const { values } = parseArgs({ options: { files: { type: 'string', default: '10000' } } });
const FILES = parseInt(values.files, 10);
const BASE = process.env.API_URL || 'http://localhost:3000';

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '')) {
  throw new Error('DATABASE_URL must point at localhost');
}

const res = await fetch(`${BASE}/api/v1/admin/organizations`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.ADMIN_TOKEN },
  body: JSON.stringify({ name: `bench-${Date.now()}` }),
});
if (res.status !== 201) throw new Error(`org creation failed: ${res.status} ${await res.text()}`);
const { organization, apiKey } = await res.json();

const prisma = new PrismaClient();
const bucket = process.env.S3_BUCKET || 'cloudvault-files';
const start = Date.now() - FILES * 1000;

for (let i = 0; i < FILES; i += 1000) {
  const batch = Array.from({ length: Math.min(1000, FILES - i) }, (_, j) => {
    const n = i + j;
    return {
      organizationId: organization.id,
      bucket,
      key: `${organization.id}/bench-${n}/file-${n}.txt`,
      originalName: `file-${n}.txt`,
      mimeType: 'text/plain',
      size: BigInt(1024),
      status: 'PROCESSED',
      checksum: 'seeded',
      createdAt: new Date(start + n * 1000),
    };
  });
  await prisma.file.createMany({ data: batch });
}

const ids = await prisma.file.findMany({
  where: { organizationId: organization.id },
  select: { id: true },
  orderBy: { createdAt: 'asc' },
});
const totalFiles = await prisma.file.count();
await prisma.$disconnect();

writeFileSync(
  new URL('./.seed.json', import.meta.url),
  JSON.stringify({ apiKey: apiKey.key, orgId: organization.id, tenantFiles: ids.length, totalFiles, fileIds: ids.map((f) => f.id) })
);
console.log(`Seeded ${ids.length} files for tenant ${organization.id} (${totalFiles} files in table)`);
