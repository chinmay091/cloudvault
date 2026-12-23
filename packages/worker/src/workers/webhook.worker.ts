import crypto from 'crypto';
import { Job, Worker } from 'bullmq';
import { getConnection, QUEUE_NAMES, WebhookJobData } from '../config/queue.js';
import { prisma } from '../lib/prisma.js';
import { safePost } from '../lib/safe-post.js';
import { WebhookDeliveryStatus } from '../../generated/prisma/index.js';

/**
 * Webhook Worker
 * Sends saved deliveries, signed with the endpoint's secret. Any 2xx response counts as delivered.
 * A delivery can arrive more than once, so receivers should ignore ids they have seen.
 */

/** Receivers recompute this over `<timestamp>.<raw body>` to check who sent it, and when */
export function sign(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export async function deliverWebhook(job: Job<WebhookJobData>): Promise<{ status: string }> {
  const delivery = await prisma.webhookDelivery.findUnique({
    where: { id: job.data.deliveryId },
    include: { endpoint: true },
  });
  // The endpoint was deleted, or this delivery already finished
  if (!delivery || delivery.status !== WebhookDeliveryStatus.PENDING) {
    return { status: delivery?.status ?? 'MISSING' };
  }

  const body = JSON.stringify({ id: delivery.id, ...(delivery.payload as object) });
  let responseStatus: number | null = null;
  let error: string | null = null;
  try {
    responseStatus = await safePost(delivery.endpoint.url, body, {
      'Content-Type': 'application/json',
      'User-Agent': 'CloudVault-Webhooks/1.0',
      'X-CloudVault-Event': delivery.event,
      'X-CloudVault-Signature': sign(delivery.endpoint.secret, Math.floor(Date.now() / 1000), body),
    });
    if (responseStatus < 200 || responseStatus > 299) error = `HTTP ${responseStatus}`;
  } catch (e) {
    error = (e as Error).message.slice(0, 300);
  }

  const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  const status = !error ? 'DELIVERED' : lastAttempt ? 'FAILED' : 'PENDING';
  await prisma.webhookDelivery.updateMany({
    where: { id: delivery.id },
    data: { status, attempts: { increment: 1 }, responseStatus, error },
  });

  if (error) throw new Error(error); // BullMQ tries again later
  return { status };
}

export function createWebhookWorker(): Worker<WebhookJobData> {
  const worker = new Worker<WebhookJobData>(QUEUE_NAMES.WEBHOOKS, deliverWebhook, {
    connection: getConnection(),
    concurrency: 5,
  });

  worker.on('failed', (job, error) => {
    console.error(`[WEBHOOK] Delivery ${job?.data.deliveryId} failed (try ${job?.attemptsMade}):`, error.message);
  });
  worker.on('error', (error) => {
    console.error('[WEBHOOK ERROR]:', error);
  });

  return worker;
}
