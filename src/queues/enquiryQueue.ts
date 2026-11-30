import { Queue } from 'bullmq';
import { createRedisConnection, REDIS_KEY_PREFIX } from '../services/redisClient.js';

export interface EnquiryJobData {
  enquiryId: string;
  name: string;
  email: string;
  phone: string;
  reason: string;
  createdAt: string;
}

const redisConnection = createRedisConnection();
redisConnection.on('error', (err: any) => {
  if (process.env.NODE_ENV !== 'test') {
    console.warn(`[BullMQ EnquiryQueue Redis Notice] ${err.message}`);
  }
});

export const enquiryQueue = new Queue<EnquiryJobData>('enquiry-queue', {
  connection: redisConnection,
  prefix: REDIS_KEY_PREFIX,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { age: 3600 }, // keep 1 h for debugging; Postgres is source of truth
    removeOnFail: false,
  },
});

export function enquiryJobId(enquiryId: string): string {
  return `enquiry-${enquiryId}`;
}

/**
 * Enqueues a job to persist the confirmed enquiry to PostgreSQL and notify the host.
 * BullMQ deduplicates by jobId so retrying with the same enquiryId is safe.
 */
export async function enqueueEnquiry(data: EnquiryJobData): Promise<string | undefined> {
  const job = await enquiryQueue.add('persist_enquiry', data, {
    jobId: enquiryJobId(data.enquiryId),
  });
  return job.id;
}
