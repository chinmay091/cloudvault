import { prisma } from '../lib/prisma.js';
import { FileStatus, Prisma } from '../../generated/prisma/index.js';
import { createAuditLog, auditContext, AuditActions } from './audit.service.js';

/**
 * File Service
 * Handles file metadata operations
 */

export interface CreateFileParams {
  organizationId: string;
  bucket: string;
  key: string;
  originalName: string;
  mimeType: string;
  size: number;
  uploadedBy: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Create a new file record (status: PENDING_UPLOAD)
 */
export async function createFileRecord(params: CreateFileParams) {
  const file = await prisma.file.create({
    data: {
      organizationId: params.organizationId,
      bucket: params.bucket,
      key: params.key,
      originalName: params.originalName,
      mimeType: params.mimeType,
      size: BigInt(params.size),
      uploadedBy: params.uploadedBy,
      tags: params.tags ?? [],
      metadata: params.metadata as Prisma.InputJsonValue ?? undefined,
      status: FileStatus.PENDING_UPLOAD,
    },
  });
  
  return file;
}

/**
 * Get a file by ID
 */
export async function getFileById(fileId: string, organizationId: string) {
  const file = await prisma.file.findFirst({
    where: {
      id: fileId,
      organizationId,
      status: { not: FileStatus.DELETED },
    },
  });
  
  return file;
}

/**
 * List files for an organization with pagination
 */
export async function listFiles(
  organizationId: string,
  options?: {
    page?: number;
    pageSize?: number;
    status?: FileStatus;
  }
) {
  const page = options?.page ?? 1;
  const pageSize = Math.min(options?.pageSize ?? 20, 100);
  const skip = (page - 1) * pageSize;
  
  const where = {
    organizationId,
    status: options?.status ?? { not: FileStatus.DELETED },
  };
  
  const [files, total] = await Promise.all([
    prisma.file.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: pageSize,
    }),
    prisma.file.count({ where }),
  ]);
  
  return {
    data: files.map(serializeFile),
    pagination: {
      page,
      pageSize,
      totalItems: total,
      totalPages: Math.ceil(total / pageSize),
    },
  };
}

/**
 * Search an organization's files by name, tag and contents, best matches first.
 * Names and tags match any part of the word; contents match whole words, in any form
 * ("invoice" finds "invoices").
 */
export async function searchFiles(
  organizationId: string,
  options: { q: string; tag?: string; page: number; pageSize: number }
) {
  const { q, tag, page, pageSize } = options;
  const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const query = Prisma.sql`websearch_to_tsquery('english', ${q})`;

  // Contents are matched on their own first, so Postgres can use the text index.
  // The total comes first, so it is returned even when the page is empty.
  const rows = await prisma.$queryRaw<{ total: number; id: string | null; snippet: string | null }[]>`
    WITH content AS MATERIALIZED (
      SELECT t."fileId", ts_rank(t."tsv", ${query}) AS rank
      FROM "FileText" t JOIN "File" f ON f."id" = t."fileId"
      WHERE f."organizationId" = ${organizationId} AND t."tsv" @@ ${query}
    ), candidates AS (
      SELECT f."id", f."createdAt", content.rank AS content_rank,
        f."originalName" ILIKE ${pattern} AS in_name,
        EXISTS (SELECT 1 FROM unnest(f."tags") tag WHERE tag ILIKE ${pattern}) AS in_tags
      FROM "File" f LEFT JOIN content ON content."fileId" = f."id"
      WHERE f."organizationId" = ${organizationId} AND f."status" <> 'DELETED'
        ${tag === undefined ? Prisma.empty : Prisma.sql`AND ${tag} = ANY(f."tags")`}
    ), matches AS MATERIALIZED (
      SELECT *, in_name::int + in_tags::int + COALESCE(content_rank, 0) AS score FROM candidates
      WHERE in_name OR in_tags OR content_rank IS NOT NULL
    ), page AS (
      SELECT * FROM matches ORDER BY score DESC, "createdAt" DESC, "id"
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    )
    SELECT count.total, page."id", CASE WHEN content_rank IS NOT NULL THEN
      ts_headline('english', t."text", ${query}, 'MaxFragments=1, MaxWords=25, MinWords=10, StartSel="", StopSel=""')
    END AS snippet
    FROM (SELECT count(*)::int AS total FROM matches) count
      LEFT JOIN page ON true
      LEFT JOIN "FileText" t ON t."fileId" = page."id"
    ORDER BY score DESC, page."createdAt" DESC, page."id"`;
  const { total } = rows[0];

  const files = await prisma.file.findMany({ where: { id: { in: rows.flatMap((r) => r.id ?? []) }, organizationId } });
  const byId = new Map(files.map((file) => [file.id, file]));

  return {
    data: rows.flatMap(({ id, snippet }) => {
      const file = id && byId.get(id);
      return file ? [{ ...serializeFile(file), snippet }] : [];
    }),
    pagination: { page, pageSize, totalItems: total, totalPages: Math.ceil(total / pageSize) },
  };
}

/**
 * Update file status
 */
export async function updateFileStatus(
  fileId: string,
  organizationId: string,
  status: FileStatus,
  processingState?: Record<string, unknown>
) {
  return prisma.file.update({
    where: { id: fileId, organizationId },
    data: {
      status,
      ...(processingState && { processingState: processingState as Prisma.InputJsonValue }),
    },
  });
}

/**
 * Mark file as uploaded (called after S3 upload confirmation)
 * Only moves PENDING_UPLOAD -> UPLOADED, so concurrent confirms succeed once.
 * Returns null if the file was not pending.
 */
export async function markFileUploaded(fileId: string, organizationId: string) {
  const res = await prisma.file.updateMany({
    where: { id: fileId, organizationId, status: FileStatus.PENDING_UPLOAD },
    data: { status: FileStatus.UPLOADED },
  });

  if (res.count === 0) {
    return null;
  }

  return prisma.file.findFirst({ where: { id: fileId, organizationId } });
}

/**
 * Undo markFileUploaded when processing could not be queued, so the client can confirm again
 */
export async function revertFileUploaded(fileId: string, organizationId: string) {
  await prisma.file.updateMany({
    where: { id: fileId, organizationId, status: FileStatus.UPLOADED },
    data: { status: FileStatus.PENDING_UPLOAD },
  });
}

/**
 * Soft delete a file. The cleanup worker deletes its stored object.
 */
export async function softDeleteFile(
  fileId: string,
  audit: ReturnType<typeof auditContext>
) {
  // What was read from the file goes with it
  const [file] = await prisma.$transaction([
    prisma.file.update({
      where: { id: fileId, organizationId: audit.organizationId },
      data: { status: FileStatus.DELETED, processingState: { objectDeleted: false }, extractedMetadata: Prisma.DbNull },
    }),
    prisma.fileText.deleteMany({ where: { fileId } }),
  ]);
  
  // Create audit log
  await createAuditLog({
    ...audit,
    fileId,
    action: AuditActions.DELETED,
  });
  
  return file;
}

/**
 * Update file metadata after processing
 */
export async function updateFileMetadata(
  fileId: string,
  metadata: Record<string, unknown>,
  checksum?: string
) {
  return prisma.file.update({
    where: { id: fileId },
    data: {
      metadata: metadata as Prisma.InputJsonValue,
      ...(checksum && { checksum }),
      status: FileStatus.PROCESSED,
    },
  });
}

/**
 * Serialize file for API response (handle BigInt)
 */
export function serializeFile(file: {
  id: string;
  organizationId: string;
  bucket: string;
  key: string;
  originalName: string;
  mimeType: string;
  size: bigint;
  checksum: string | null;
  status: FileStatus;
  processingState: unknown;
  metadata: unknown;
  extractedMetadata: unknown;
  tags: string[];
  uploadedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: file.id,
    originalName: file.originalName,
    mimeType: file.mimeType,
    size: Number(file.size),
    checksum: file.checksum,
    status: file.status,
    metadata: file.metadata,
    extractedMetadata: file.extractedMetadata,
    tags: file.tags,
    createdAt: file.createdAt.toISOString(),
    updatedAt: file.updatedAt.toISOString(),
  };
}
