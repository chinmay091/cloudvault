import crypto from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { Job, Queue } from 'bullmq';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { prisma } from '../src/lib/prisma.js';
import { isPrivateAddress, safePost } from '../src/lib/safe-post.js';
import { closeWebhookQueue, getWebhookQueue } from '../src/lib/webhooks.js';
import { processFile } from '../src/workers/file.worker.js';
import { createWebhookWorker, deliverWebhook, sign } from '../src/workers/webhook.worker.js';
import { deleteOldDeliveries, expireStaleUploads, requeueLostDeliveries } from '../src/workers/cleanup.worker.js';
import { closeConnection, FileJobData, WebhookJobData } from '../src/config/queue.js';
import { pdf } from './fixtures.js';

const bucket = process.env.S3_BUCKET!;
const s3 = new S3Client({ region: process.env.AWS_REGION, endpoint: process.env.S3_ENDPOINT, forcePathStyle: true });

type Received = { headers: http.IncomingHttpHeaders; body: string };
let received: Received[] = [];
let respondWith = 200;
let server: http.Server;
let base: string;
let orgId: string;
let endpoint: { id: string; secret: string };

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

async function makeFile(content: Buffer, data: { status?: string; createdAt?: Date } = {}) {
  const key = `${orgId}/${crypto.randomUUID()}/report.pdf`;
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: content }));
  return prisma.file.create({
    data: {
      organizationId: orgId, bucket, key, originalName: 'report.pdf', mimeType: 'application/pdf',
      size: BigInt(content.length), status: (data.status ?? 'UPLOADED') as never, createdAt: data.createdAt,
      metadata: { invoice: 7 },
    },
  });
}

const fileJob = (file: { id: string; key: string }) =>
  ({ data: { fileId: file.id, organizationId: orgId, key: file.key, bucket, mimeType: 'application/pdf' }, attemptsMade: 0, opts: { attempts: 3 } }) as unknown as Job<FileJobData>;
const deliveryJob = (deliveryId: string, attemptsMade = 0) =>
  ({ data: { deliveryId }, attemptsMade, opts: { attempts: 8 } }) as unknown as Job<WebhookJobData>;
const deliveries = () => prisma.webhookDelivery.findMany({ where: { endpointId: endpoint.id }, orderBy: { createdAt: 'asc' } });
const makeDelivery = (data: object = {}) =>
  prisma.webhookDelivery.create({ data: { endpointId: endpoint.id, event: 'file.processed', payload: { event: 'file.processed' }, ...data } });

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      if (respondWith === 302) res.setHeader('Location', `${base}/elsewhere`);
      res.writeHead(respondWith).end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await getWebhookQueue().obliterate({ force: true });
});

beforeEach(async () => {
  process.env.WEBHOOK_ALLOW_PRIVATE = 'true';
  received = [];
  respondWith = 200;
  orgId = (await prisma.organization.create({ data: { name: `webhook-test-${Date.now()}` } })).id;
  endpoint = await prisma.webhookEndpoint.create({ data: { organizationId: orgId, url: `${base}/hook`, secret: 'whsec_test' } });
});

afterEach(async () => {
  delete process.env.WEBHOOK_ALLOW_PRIVATE;
  await prisma.organization.delete({ where: { id: orgId } });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await getWebhookQueue().obliterate({ force: true });
  await closeWebhookQueue();
  await closeConnection();
  await prisma.$disconnect();
  server.close();
});

describe('file events', () => {
  it('a processed file reaches the endpoint through the real queue, signed', async () => {
    const worker = createWebhookWorker();
    const file = await makeFile(pdf(['hello'], { title: 'Plan' }));

    await processFile(fileJob(file));
    await vi.waitFor(async () => expect((await deliveries())[0]?.status).toBe('DELIVERED'), { timeout: 10_000 });
    await worker.close();

    expect(received).toHaveLength(1);
    const { headers, body } = received[0];
    const [, timestamp, signature] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(headers['x-cloudvault-signature'] as string)!;
    expect(signature).toBe(crypto.createHmac('sha256', 'whsec_test').update(`${timestamp}.${body}`).digest('hex'));
    expect(Math.abs(Date.now() / 1000 - Number(timestamp))).toBeLessThan(30);
    expect(headers['x-cloudvault-event']).toBe('file.processed');

    const [delivery] = await deliveries();
    expect(delivery).toMatchObject({ attempts: 1, responseStatus: 200, error: null });
    expect(JSON.parse(body)).toMatchObject({
      id: delivery.id,
      event: 'file.processed',
      file: { id: file.id, status: 'PROCESSED', metadata: { invoice: 7 }, extractedMetadata: { pageCount: 1, title: 'Plan', author: null } },
    });
  });

  it('a rejected file reports why', async () => {
    const file = await makeFile(Buffer.from('not a pdf'));
    await expect(processFile(fileJob(file))).rejects.toThrow();

    const [delivery] = await deliveries();
    expect(delivery.event).toBe('file.failed');
    expect(delivery.payload).toMatchObject({ error: 'Type mismatch: contents are not application/pdf', file: { status: 'FAILED' } });
  });

  it('an internal problem is reported without its details', async () => {
    const file = await makeFile(pdf(['x']));
    await prisma.file.update({ where: { id: file.id }, data: { bucket: 'no-such-bucket' } });
    await expect(processFile({ ...fileJob(file), attemptsMade: 2 } as Job<FileJobData>)).rejects.toThrow();
    expect((await deliveries())[0].payload).toMatchObject({ error: 'processing_failed' });
  });

  it('an expired upload is reported', async () => {
    await makeFile(pdf(['x']), { status: 'PENDING_UPLOAD', createdAt: hoursAgo(3) });
    await expireStaleUploads();
    expect((await deliveries())[0].payload).toMatchObject({ error: 'upload_expired' });
  });

  it('processing the same file twice sends one event, and other organizations get none', async () => {
    const other = await prisma.organization.create({ data: { name: 'other', webhooks: { create: { url: base, secret: 's' } } } });
    const file = await makeFile(pdf(['x']));
    await Promise.all([processFile(fileJob(file)), processFile(fileJob(file))]);

    expect(await deliveries()).toHaveLength(1);
    expect(await prisma.webhookDelivery.count({ where: { endpoint: { organizationId: other.id } } })).toBe(0);
    await prisma.organization.delete({ where: { id: other.id } });
  });
});

describe('failed deliveries', () => {
  it('stay pending while there are tries left, then succeed', async () => {
    const { id } = await makeDelivery();
    respondWith = 500;
    await expect(deliverWebhook(deliveryJob(id))).rejects.toThrow('HTTP 500');
    expect((await deliveries())[0]).toMatchObject({ status: 'PENDING', attempts: 1, responseStatus: 500, error: 'HTTP 500' });

    respondWith = 204;
    await deliverWebhook(deliveryJob(id, 1));
    expect((await deliveries())[0]).toMatchObject({ status: 'DELIVERED', attempts: 2, responseStatus: 204, error: null });

    await deliverWebhook(deliveryJob(id, 2));
    expect(received).toHaveLength(2); // Finished deliveries are not sent again
  });

  it('are marked FAILED after the last try', async () => {
    const { id } = await makeDelivery();
    respondWith = 500;
    await expect(deliverWebhook(deliveryJob(id, 7))).rejects.toThrow();
    expect((await deliveries())[0].status).toBe('FAILED');
  });

  it('do not follow redirects', async () => {
    const { id } = await makeDelivery();
    respondWith = 302;
    await expect(deliverWebhook(deliveryJob(id))).rejects.toThrow('HTTP 302');
    expect(received).toHaveLength(1);
  });

  it('are queued again if their job was lost, but not while it is waiting', async () => {
    const queue: Queue<WebhookJobData> = getWebhookQueue();
    const lost = await makeDelivery({ updatedAt: hoursAgo(1) });
    const tooOld = await makeDelivery({ createdAt: hoursAgo(25), updatedAt: hoursAgo(25) });

    await requeueLostDeliveries(queue);
    expect(await queue.getJob(lost.id)).toBeDefined();
    expect(await queue.getJob(tooOld.id)).toBeUndefined();
    expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: tooOld.id } })).status).toBe('FAILED');

    const waiting = await queue.getWaitingCount();
    await requeueLostDeliveries(queue);
    expect(await queue.getWaitingCount()).toBe(waiting);
  });

  it('are deleted after 30 days', async () => {
    const old = await makeDelivery({ createdAt: hoursAgo(31 * 24) });
    const recent = await makeDelivery({ createdAt: hoursAgo(29 * 24) });
    await deleteOldDeliveries();
    expect((await deliveries()).map((d) => d.id)).toEqual([recent.id]);
    expect(old.id).not.toBe(recent.id);
  });
});

describe('private networks', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::', 'fd00::1', 'fe80::1',
  ])('%s is private', (address) => expect(isPrivateAddress(address)).toBe(true));

  it.each(['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'])('%s is public', (address) =>
    expect(isPrivateAddress(address)).toBe(false)
  );

  it('cannot be reached, however the address is written', async () => {
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
    const port = new URL(base).port;
    for (const host of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '2130706433', '0x7f.1']) {
      await expect(safePost(`https://${host}:${port}/`, '{}', {}), host).rejects.toThrow('Private network');
    }
    await expect(safePost(base, '{}', {})).rejects.toThrow('must use https');
    expect(received).toHaveLength(0);
  });
});

it('sign covers the timestamp and the body', () => {
  expect(sign('s', 1, 'a')).not.toBe(sign('s', 2, 'a'));
  expect(sign('s', 1, 'a')).not.toBe(sign('s', 1, 'b'));
});
