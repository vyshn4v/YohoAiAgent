import crypto from 'crypto';
import { Queue } from 'bullmq';
import { createRedisConnection, redisClient } from '../services/redisClient.js';

const LEAD_RECEIPT_TTL_SECONDS = 86400 * 30; // Match 30-day enquiry TTL without storing PII in receipt
const LEAD_JOB_RETENTION_SECONDS = 3600; // Retain BullMQ job briefly while durable receipt covers 30d window

export interface OtpEmailPayload {
  type: 'otp_email';
  email: string;
  name?: string;
  otp: string;
}

export interface LeadNotificationPayload {
  type: 'lead_notification';
  name: string;
  email: string;
  phone: string;
  reason: string;
}

export type EmailJobData = OtpEmailPayload | LeadNotificationPayload;

const redisConnection = createRedisConnection();
redisConnection.on('error', (err: any) => {
  if (process.env.NODE_ENV !== 'test') {
    console.warn(`[BullMQ Redis Notice] ${err.message}`);
  }
});

export const emailQueue = new Queue<EmailJobData>('email-queue', {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1500,
    },
    removeOnComplete: true,
    removeOnFail: false,
  },
});

export function otpJobIdFromHash(hashedOtp: string): string {
  return `otp-${hashedOtp.slice(0, 24)}`;
}

/**
 * Enqueues an OTP delivery email job.
 */
export async function enqueueOtpEmail(
  email: string,
  otp: string,
  name?: string,
  hashedOtp?: string
) {
  const jobId = hashedOtp
    ? otpJobIdFromHash(hashedOtp)
    : `otp-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const job = await emailQueue.add(
    'send_otp',
    {
      type: 'otp_email',
      email,
      name,
      otp,
    },
    {
      jobId,
    }
  );
  return job.id;
}

function leadNotificationReceiptKey(enquiryId: string): string {
  return `lead_notified-${enquiryId}`;
}

/**
 * Enqueues a notification email to the host when a lead is scheduled.
 * Uses a BullMQ-valid jobId and a durable 30-day receipt written only after enqueue succeeds.
 */
export async function enqueueLeadNotification(lead: {
  enquiryId?: string;
  name: string;
  email: string;
  phone: string;
  reason: string;
}) {
  const { enquiryId, ...payload } = lead;
  const fallbackEmailHash = crypto
    .createHash('sha256')
    .update(lead.email.toLowerCase().trim())
    .digest('hex')
    .slice(0, 12);
  const stableJobId = enquiryId ? `lead-${enquiryId}` : `lead-${fallbackEmailHash}-${Date.now()}`;

  if (enquiryId && redisClient.status !== 'end') {
    try {
      const existingReceipt = await redisClient.get(leadNotificationReceiptKey(enquiryId));
      if (existingReceipt) {
        return existingReceipt;
      }
    } catch {
      // Proceed to BullMQ enqueue if receipt check fails transiently
    }
  }

  const job = await emailQueue.add(
    'lead_notification',
    {
      type: 'lead_notification',
      ...payload,
    },
    {
      jobId: stableJobId,
      ...(enquiryId ? { removeOnComplete: { age: LEAD_JOB_RETENTION_SECONDS } } : {}),
    }
  );

  const acceptedId = job?.id ? String(job.id) : stableJobId;
  if (enquiryId && redisClient.status !== 'end') {
    try {
      await redisClient.set(
        leadNotificationReceiptKey(enquiryId),
        acceptedId,
        'EX',
        LEAD_RECEIPT_TTL_SECONDS
      );
    } catch {
      // BullMQ removeOnComplete retention still guards near-term retries if receipt write fails
    }
  }

  return acceptedId;
}
