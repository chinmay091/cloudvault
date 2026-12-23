import { Queue } from 'bullmq';
import { File, Prisma } from '../../generated/prisma/index.js';
import { createQueue, QUEUE_NAMES, WEBHOOK_JOB_OPTIONS, WEBHOOK_JOBS, WebhookJobData } from '../config/queue.js';

/**
 * Webhook events
 *
 * Deliveries are saved in the same transaction as the change they report, and queued after it
 * commits. If queueing fails or Redis loses the job, the cleanup worker queues them again.
 */

export type WebhookEvent = 'file.processed' | 'file.failed';

let queue: Queue<WebhookJobData> | null = null;

export function getWebhookQueue(): Queue<WebhookJobData> {
  queue ??= createQueue(QUEUE_NAMES.WEBHOOKS);
  return queue;
}

export async function closeWebhookQueue(): Promise<void> {
  await queue?.close();
  queue = null;
}

/** Save one delivery per endpoint of the organization. Returns their ids for queueDeliveries. */
export async function createDeliveries(
  tx: Prisma.TransactionClient,
  fileId: string,
  event: WebhookEvent,
  error?: string
): Promise<string[]> {
  const file = await tx.file.findUniqueOrThrow({
    where: { id: fileId },
    include: { organization: { include: { webhooks: { select: { id: true } } } } },
  });

  const ids: string[] = [];
  for (const endpoint of file.organization.webhooks) {
    const delivery = await tx.webhookDelivery.create({
      data: { endpointId: endpoint.id, event, payload: payload(file, event, error) },
    });
    ids.push(delivery.id);
  }
  return ids;
}

function payload(file: File, event: WebhookEvent, error?: string): Prisma.InputJsonObject {
  return {
    event,
    createdAt: new Date().toISOString(),
    file: {
      id: file.id,
      originalName: file.originalName,
      mimeType: file.mimeType,
      size: Number(file.size),
      status: file.status,
      checksum: file.checksum,
      extractedMetadata: file.extractedMetadata,
      metadata: file.metadata,
      tags: file.tags,
    },
    ...(error && { error }),
  };
}

export async function queueDelivery(deliveryId: string): Promise<void> {
  await getWebhookQueue().add(WEBHOOK_JOBS.DELIVER, { deliveryId }, { ...WEBHOOK_JOB_OPTIONS, jobId: deliveryId });
}

export async function queueDeliveries(deliveryIds: string[]): Promise<void> {
  try {
    for (const id of deliveryIds) await queueDelivery(id);
  } catch (error) {
    console.error('[WEBHOOK] Could not queue deliveries, the cleanup worker will retry:', (error as Error).message);
  }
}
