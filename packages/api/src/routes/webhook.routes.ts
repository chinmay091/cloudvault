import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { authMiddleware, requirePermission } from '../middlewares/auth.middleware.js';
import { createWebhookSchema, listDeliveriesQuerySchema } from '../validators/webhook.validators.js';
import { createAuditLog, auditContext, AuditActions } from '../services/audit.service.js';
import { prisma } from '../lib/prisma.js';

export const webhookRoutes = Router();

const MAX_ENDPOINTS = 10;

webhookRoutes.use(authMiddleware, requirePermission('admin'));

function sendError(res: Response, status: number, code: string, message: string, details?: unknown): void {
  res.status(status).json({ error: { code, message, details } });
}

/**
 * POST /api/v1/webhooks
 * Register a URL that is called when a file has been processed or has failed
 */
webhookRoutes.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const validation = createWebhookSchema.safeParse(req.body);
    if (!validation.success) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid request body', validation.error.errors);
    }

    const { organizationId } = req.auth!;
    if ((await prisma.webhookEndpoint.count({ where: { organizationId } })) >= MAX_ENDPOINTS) {
      return sendError(res, 400, 'LIMIT_REACHED', `An organization can have at most ${MAX_ENDPOINTS} webhooks`);
    }

    const secret = `whsec_${crypto.randomBytes(32).toString('hex')}`;
    const { id, url, createdAt } = await prisma.webhookEndpoint.create({
      data: { organizationId, url: validation.data.url, secret },
    });
    await createAuditLog({ ...auditContext(req), action: AuditActions.WEBHOOK_CREATED, details: { webhookId: id } });

    res.status(201).json({
      data: { id, url, createdAt, secret },
      warning: 'Save this secret now! It will not be shown again.',
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/webhooks
 */
webhookRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await prisma.webhookEndpoint.findMany({
      where: { organizationId: req.auth!.organizationId },
      select: { id: true, url: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/v1/webhooks/:id
 * Also cancels its pending deliveries
 */
webhookRoutes.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { count } = await prisma.webhookEndpoint.deleteMany({
      where: { id: req.params.id, organizationId: req.auth!.organizationId },
    });
    if (count === 0) return sendError(res, 404, 'NOT_FOUND', 'Webhook not found');

    await createAuditLog({ ...auditContext(req), action: AuditActions.WEBHOOK_DELETED, details: { webhookId: req.params.id } });
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/webhooks/:id/deliveries
 * What was sent in the last 30 days, and whether it arrived
 */
webhookRoutes.get('/:id/deliveries', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const validation = listDeliveriesQuerySchema.safeParse(req.query);
    if (!validation.success) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid query parameters', validation.error.errors);
    }

    const endpoint = await prisma.webhookEndpoint.findFirst({
      where: { id: req.params.id, organizationId: req.auth!.organizationId },
    });
    if (!endpoint) return sendError(res, 404, 'NOT_FOUND', 'Webhook not found');

    const { page, pageSize, status } = validation.data;
    const where = { endpointId: endpoint.id, status };
    const [data, total] = await Promise.all([
      prisma.webhookDelivery.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.webhookDelivery.count({ where }),
    ]);
    res.json({ data, pagination: { page, pageSize, totalItems: total, totalPages: Math.ceil(total / pageSize) } });
  } catch (error) {
    next(error);
  }
});
