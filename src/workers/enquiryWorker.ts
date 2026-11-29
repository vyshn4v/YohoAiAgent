import { Worker, Job } from 'bullmq';
import { createRedisConnection } from '../services/redisClient.js';
import { EnquiryJobData } from '../queues/enquiryQueue.js';
import { initEnquiryTable, saveEnquiry } from '../services/enquiryService.js';
import { enqueueLeadNotification } from '../queues/emailQueue.js';
import { createNodeLogger } from '../utils/nodeLogger.js';

/**
 * Processes one confirmed-enquiry job: persists to PostgreSQL and enqueues host email notification.
 * Both operations are idempotent across BullMQ retries.
 */
export async function processEnquiryJob(
  data: EnquiryJobData,
  log = createNodeLogger('EnquiryWorker')
): Promise<void> {
  const { enquiryId, name, email, phone, reason, createdAt } = data;
  log.start({ enquiryId, email });

  // 1. Persist to PostgreSQL (ON CONFLICT DO NOTHING — safe to retry)
  await saveEnquiry({ id: enquiryId, name, email, phone, reason, status: 'confirmed', createdAt });

  // 2. Notify host via email queue (receipt key in Redis deduplicates across retries)
  await enqueueLeadNotification({ enquiryId, name, email, phone, reason });

  log.done({ enquiryId });
}

/**
 * Starts the BullMQ worker that persists confirmed enquiries to PostgreSQL
 * and enqueues the host notification email.
 */
export function startEnquiryWorker(): Worker<EnquiryJobData> {
  const redisConnection = createRedisConnection();
  const log = createNodeLogger('EnquiryWorker');
  let tableReady = false;

  const worker = new Worker<EnquiryJobData>(
    'enquiry-queue',
    async (job: Job<EnquiryJobData>) => {
      // Ensure table exists if server booted before PostgreSQL became ready
      if (!tableReady) {
        tableReady = await initEnquiryTable();
      }

      await processEnquiryJob(job.data, log);
    },
    {
      connection: redisConnection,
      concurrency: 5,
    }
  );

  worker.on('failed', (job, err) => {
    if (process.env.NODE_ENV !== 'test') {
      log.fail(err, { enquiryId: job?.data?.enquiryId });
    }
  });

  return worker;
}

if (process.argv[1]?.includes('enquiryWorker')) {
  console.log('[EnquiryWorker] Starting standalone BullMQ enquiry worker...');
  const worker = startEnquiryWorker();

  const shutdown = async () => {
    console.log('[EnquiryWorker] Shutting down worker gracefully...');
    await worker.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
