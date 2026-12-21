import { PrismaClient } from '../../generated/prisma/index.js';

// Singleton Prisma client (generated from packages/api/prisma/schema.prisma)
export const prisma = new PrismaClient({ log: ['error'] });
