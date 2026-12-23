import { createFileProcessingWorker } from './workers/file.worker.js';
import { createCleanupWorker } from './workers/cleanup.worker.js';
import { createWebhookWorker } from './workers/webhook.worker.js';
import { closeWebhookQueue } from './lib/webhooks.js';
import { closeConnection } from './config/queue.js';
import { prisma } from './lib/prisma.js';

/**
 * CloudVault Worker Service
 * Background job processing for file operations
 */

async function main() {
  console.log('🔧 Starting CloudVault Worker...');

  // Start the file processing worker
  const fileWorker = createFileProcessingWorker();
  const webhookWorker = createWebhookWorker();
  const cleanup = await createCleanupWorker();

  console.log('✅ File processing worker started');
  console.log('📋 Listening for jobs on queues: file-processing, webhooks, cleanup');

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received. Shutting down gracefully...`);

    // Close the workers (wait for current jobs to complete)
    await Promise.all([fileWorker.close(), webhookWorker.close(), cleanup.worker.close()]);
    await Promise.all([cleanup.queue.close(), cleanup.fileQueue.close(), closeWebhookQueue()]);
    console.log('📤 Worker stopped');

    // Close Redis and database connections
    await closeConnection();
    await prisma.$disconnect();
    console.log('📤 Connections closed');

    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Keep the process running
  console.log('🚀 Worker is running. Press Ctrl+C to stop.');
}

main().catch((err) => {
  console.error('Failed to start worker:', err);
  process.exit(1);
});
