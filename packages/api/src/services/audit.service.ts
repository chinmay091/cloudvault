import { Request } from 'express';
import { prisma } from '../lib/prisma.js';

/**
 * Audit Service
 * Creates immutable audit log entries for all file operations
 */

export interface AuditLogParams {
  fileId?: string;
  organizationId: string;
  action: string;
  actor: string;
  ipAddress?: string;
  userAgent?: string;
  details?: Record<string, unknown>;
  correlationId?: string;
}

// Audit action constants
export const AuditActions = {
  UPLOAD_REQUESTED: 'upload_requested',
  UPLOADED: 'uploaded',
  DOWNLOAD_REQUESTED: 'download_requested',
  PROCESSED: 'processed',
  PROCESSING_FAILED: 'processing_failed',
  DELETED: 'deleted',
  ACCESSED: 'accessed',
  API_KEY_CREATED: 'api_key_created',
  API_KEY_REVOKED: 'api_key_revoked',
  WEBHOOK_CREATED: 'webhook_created',
  WEBHOOK_DELETED: 'webhook_deleted',
} as const;

/**
 * Who made the request, and from where
 */
export function auditContext(req: Request) {
  return {
    organizationId: req.auth!.organizationId,
    actor: req.auth!.apiKeyId,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent']?.slice(0, 500),
    correlationId: req.correlationId,
  };
}

/**
 * Create an audit log entry
 * This is fire-and-forget to avoid blocking the main request
 */
export async function createAuditLog(params: AuditLogParams): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        fileId: params.fileId,
        organizationId: params.organizationId,
        action: params.action,
        actor: params.actor,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        details: params.details as object | undefined,
        correlationId: params.correlationId,
      },
    });
  } catch (error) {
    // Log but don't throw - audit failures shouldn't break the main flow
    console.error('Failed to create audit log:', error);
  }
}

/**
 * List an organization's audit logs, newest first
 */
export async function listAuditLogs(
  organizationId: string,
  options: { page: number; pageSize: number; fileId?: string; action?: string }
) {
  const { page, pageSize, fileId, action } = options;
  const where = { organizationId, fileId, action };

  const [data, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      select: {
        id: true,
        fileId: true,
        action: true,
        actor: true,
        ipAddress: true,
        userAgent: true,
        details: true,
        correlationId: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.auditLog.count({ where }),
  ]);

  return {
    data,
    pagination: { page, pageSize, totalItems: total, totalPages: Math.ceil(total / pageSize) },
  };
}
