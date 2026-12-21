import { app } from './app.js';
import { connectDatabase, disconnectDatabase } from './lib/prisma.js';
import { logger } from './lib/logger.js';
import { closeQueueConnection } from './services/queue.service.js';

const PORT = process.env.PORT || 3000;

async function main() {
  await connectDatabase();
  
  app.listen(PORT, () => {
    logger.info({ port: PORT }, '🚀 CloudVault API running');
    console.log(`🚀 CloudVault API running on port ${PORT}`);
    console.log(`📋 Health: http://localhost:${PORT}/health/live`);
    console.log(`📊 Metrics: http://localhost:${PORT}/health/metrics`);
    console.log(`📁 Files API: http://localhost:${PORT}/api/v1/files`);
    console.log(`🔑 Admin API: http://localhost:${PORT}/api/v1/admin`);
  });
  
  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down...');
    await disconnectDatabase();
    await closeQueueConnection();
    process.exit(0);
  };
  
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start');
  process.exit(1);
});