import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { logger } from './lib/logger.js';
import { requestLoggerMiddleware } from './middlewares/requestLogger.middleware.js';
import { fileRoutes } from './routes/file.routes.js';
import { adminRoutes } from './routes/admin.routes.js';
import { healthRoutes } from './routes/health.routes.js';

export const app = express();

// Security middleware
app.use(helmet());
app.use(cors());
app.use(express.json());

// Request logging with correlation IDs
app.use(requestLoggerMiddleware);

// Health routes (no auth required)
app.use('/health', healthRoutes);

// Simple health check for root
app.get('/', (_req, res) => {
  res.json({ service: 'cloudvault-api', status: 'ok' });
});

// API routes
app.use('/api/v1/files', fileRoutes);
app.use('/api/v1/admin', adminRoutes);

// Error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error({ err }, 'Unhandled error');
  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: process.env.NODE_ENV === 'development' ? err.message : 'An error occurred',
    },
  });
});
