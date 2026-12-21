/**
 * BullMQ throughput for the real file-processing job (packages/worker processFile):
 * download the object from S3/MinIO, SHA-256 it, check its size, mark PROCESSED, write an audit entry.
 *
 * Usage: node bench/bullmq-throughput.mjs --jobs 2000 --concurrency 5 --size 65536 --warmup 200
 * Needs: `npm run build` (uses packages/worker/dist) and DATABASE_URL / REDIS_URL / S3_ENDPOINT on localhost.
 */
import { createRequire } from 'module';
import { parseArgs } from 'util';
import crypto from 'crypto';

const require = createRequire(import.meta.url);
const { Queue, Worker, QueueEvents } = require('bullmq');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { processFile } = require('../packages/worker/dist/workers/file.worker.js');
const { prisma } = require('../packages/worker/dist/lib/prisma.js');

const { values } = parseArgs({
  options: {
    jobs: { type: 'string', default: '2000' },
    concurrency: { type: 'string', default: '5' },
    size: { type: 'string', default: '65536' },
    warmup: { type: 'string', default: '200' },
  },
});
const JOBS = parseInt(values.jobs, 10);
const CONCURRENCY = parseInt(values.concurrency, 10);
const SIZE = parseInt(values.size, 10);
const WARMUP = parseInt(values.warmup, 10);

for (const name of ['DATABASE_URL', 'REDIS_URL', 'S3_ENDPOINT']) {
  if (!/\/\/([^@/]*@)?(localhost|127\.0\.0\.1)[:/]/.test(process.env[name] || '')) {
    throw new Error(`${name} must point at localhost`);
  }
}

const bucket = process.env.S3_BUCKET;
const connection = { url: process.env.REDIS_URL };
const s3 = new S3Client({ region: process.env.AWS_REGION, endpoint: process.env.S3_ENDPOINT, forcePathStyle: true });
const org = await prisma.organization.create({ data: { name: `bench-worker-${Date.now()}` } });

// Dataset: `count` files in UPLOADED state, each with a SIZE-byte random object in storage
async function makeFiles(count) {
  const files = [];
  for (let i = 0; i < count; i += 50) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(50, count - i) }, async () => {
        const key = `${org.id}/${crypto.randomUUID()}/bench.bin`;
        await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: crypto.randomBytes(SIZE) }));
        return prisma.file.create({
          data: { organizationId: org.id, bucket, key, originalName: 'bench.bin', mimeType: 'application/octet-stream', size: BigInt(SIZE), status: 'UPLOADED' },
        });
      })
    );
    files.push(...batch);
  }
  return files;
}

async function run(files, label) {
  const queueName = `bench-${label}-${Date.now()}`;
  const queue = new Queue(queueName, { connection });
  const events = new QueueEvents(queueName, { connection });
  await events.waitUntilReady();

  // Enqueue everything first so the measured window is processing only
  await queue.addBulk(files.map((f) => ({
    name: 'process-file',
    data: { fileId: f.id, organizationId: org.id, key: f.key, bucket, mimeType: f.mimeType },
    opts: { jobId: `process-file-${f.id}`, attempts: 3 },
  })));

  let done = 0;
  let failed = 0;
  const durations = [];
  const finished = new Promise((resolve) => {
    const check = () => { if (done + failed === files.length) resolve(); };
    events.on('completed', () => { done++; check(); });
    events.on('failed', () => { failed++; check(); });
  });

  const start = performance.now();
  const worker = new Worker(queueName, async (job) => {
    const t = performance.now();
    const result = await processFile(job);
    durations.push(performance.now() - t);
    return result;
  }, { connection, concurrency: CONCURRENCY });
  await finished;
  const elapsed = (performance.now() - start) / 1000;

  await worker.close();
  await events.close();
  await queue.obliterate({ force: true });
  await queue.close();

  durations.sort((a, b) => a - b);
  const pct = (p) => durations[Math.min(durations.length - 1, Math.ceil((p / 100) * durations.length) - 1)].toFixed(1);
  return { jobs: files.length, done, failed, elapsedSec: elapsed.toFixed(2), jobsPerSec: (done / elapsed).toFixed(1), jobMsP50: pct(50), jobMsP95: pct(95), jobMsP99: pct(99) };
}

console.log(`Preparing ${WARMUP} warm-up + ${JOBS} measured files of ${SIZE} bytes...`);
const warmFiles = await makeFiles(WARMUP);
const files = await makeFiles(JOBS);

if (WARMUP > 0) await run(warmFiles, 'warmup');
const result = await run(files, 'measured');

const processed = await prisma.file.count({ where: { id: { in: files.map((f) => f.id) }, status: 'PROCESSED' } });
console.log(JSON.stringify({ concurrency: CONCURRENCY, objectBytes: SIZE, ...result, processedInDb: processed }, null, 2));

await prisma.$disconnect();
process.exit(0);
