import type { Worker } from 'bullmq';
import { closePgPool } from '../services/pgVectorService.js';
import { redisClient } from '../services/redisClient.js';
import { startEmailWorker } from './emailWorker.js';
import { startEnquiryWorker } from './enquiryWorker.js';

export interface ActiveWorkers {
  emailWorker: Worker;
  enquiryWorker: Worker;
}

/**
 * Starts all BullMQ background workers (email dispatch + Postgres enquiry persistence).
 */
export function startAllWorkers(): ActiveWorkers {
  return {
    emailWorker: startEmailWorker(),
    enquiryWorker: startEnquiryWorker(),
  };
}

/**
 * Gracefully stops active BullMQ workers before tearing down DB/Redis connections.
 */
export async function stopAllWorkers(workers: ActiveWorkers | null): Promise<void> {
  if (!workers) return;
  await Promise.all([
    workers.emailWorker.close().catch(() => {}),
    workers.enquiryWorker.close().catch(() => {}),
  ]);
}

/**
 * Starts standalone BullMQ email & enquiry workers and registers graceful shutdown hooks.
 */
export function runStandaloneWorkers(): ActiveWorkers {
  console.log('[Workers] Starting standalone BullMQ email & enquiry workers...');
  const workers = startAllWorkers();

  const shutdown = async () => {
    console.log('[Workers] Shutting down workers gracefully...');
    await stopAllWorkers(workers);
    await closePgPool().catch(() => {});
    await redisClient.quit().catch(() => {});
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return workers;
}

const invokedPath = process.argv[1] || '';
if (invokedPath.endsWith('workers\\index.ts') || invokedPath.endsWith('workers/index.ts') || invokedPath.endsWith('workers\\index.js') || invokedPath.endsWith('workers/index.js')) {
  runStandaloneWorkers();
}
