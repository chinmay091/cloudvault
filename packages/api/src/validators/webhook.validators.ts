import { z } from 'zod';

function isAllowedUrl(value: string): boolean {
  try {
    const { protocol, username, password } = new URL(value);
    const http = protocol === 'http:' && process.env.WEBHOOK_ALLOW_PRIVATE === 'true';
    return (protocol === 'https:' || http) && !username && !password;
  } catch {
    return false;
  }
}

export const createWebhookSchema = z.object({
  url: z.string().max(2048).refine(isAllowedUrl, { message: 'Must be an https URL without a username or password' }),
});

export const listDeliveriesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  status: z.enum(['PENDING', 'DELIVERED', 'FAILED']).optional(),
});
