import crypto from 'crypto';
import { Queue } from 'bullmq';
import { config } from '../config/index.js';
import { createRedisConnection, REDIS_KEY_PREFIX, redisClient, redisKey } from '../services/redisClient.js';

const LEAD_RECEIPT_TTL_SECONDS = 86400 * 30; // Match 30-day enquiry TTL without storing PII in receipt
const LEAD_JOB_RETENTION_SECONDS = 3600; // Retain BullMQ job briefly while durable receipt covers 30d window

export interface OtpEmailPayload {
  type: 'otp_email';
  email: string;
  name?: string;
  encryptedOtp: string;
}

function otpCipherKey(): Buffer {
  return crypto.createHash('sha256').update(config.otpSecret).digest();
}

/**
 * Encrypts a short-lived OTP using AES-256-GCM before storing it inside BullMQ Redis job data.
 */
export function encryptOtpPayload(otp: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', otpCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(otp, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}.${authTag.toString('hex')}.${encrypted.toString('hex')}`;
}

/**
 * Decrypts an AES-256-GCM encrypted OTP payload inside the email worker.
 */
export function decryptOtpPayload(payload: string): string {
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted OTP job payload.');
  }
  const [ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    otpCipherKey(),
    Buffer.from(ivHex, 'hex')
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

export interface LeadEmailDetails {
  enquiryId?: string;
  name: string;
  email: string;
  phone: string;
  reason: string;
}

export interface LeadNotificationPayload {
  type: 'lead_notification';
  name: string;
  email: string;
  phone: string;
  reason: string;
}

export interface UserConfirmationPayload {
  type: 'user_confirmation';
  name: string;
  email: string;
  phone: string;
  reason: string;
}

export type EmailJobData = OtpEmailPayload | LeadNotificationPayload | UserConfirmationPayload;

const redisConnection = createRedisConnection();
redisConnection.on('error', (err: any) => {
  if (process.env.NODE_ENV !== 'test') {
    console.warn(`[BullMQ Redis Notice] ${err.message}`);
  }
});

export const emailQueue = new Queue<EmailJobData>('email-queue', {
  connection: redisConnection,
  prefix: REDIS_KEY_PREFIX,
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
      encryptedOtp: encryptOtpPayload(otp),
    },
    {
      jobId,
    }
  );
  return job.id;
}

async function enqueueEnquiryEmail(
  options: {
    type: 'lead_notification' | 'user_confirmation';
    jobIdPrefix: string;
    receiptPrefix: string;
  },
  lead: LeadEmailDetails
) {
  const { enquiryId, ...payload } = lead;
  const fallbackEmailHash = crypto
    .createHash('sha256')
    .update(lead.email.toLowerCase().trim())
    .digest('hex')
    .slice(0, 12);
  const stableJobId = enquiryId
    ? `${options.jobIdPrefix}-${enquiryId}`
    : `${options.jobIdPrefix}-${fallbackEmailHash}-${Date.now()}`;
  const receiptKey = enquiryId ? redisKey(`${options.receiptPrefix}-${enquiryId}`) : null;

  if (receiptKey && redisClient.status !== 'end') {
    try {
      const existingReceipt = await redisClient.get(receiptKey);
      if (existingReceipt) {
        return existingReceipt;
      }
    } catch {
      // Proceed to BullMQ enqueue if receipt check fails transiently
    }
  }

  const job = await emailQueue.add(
    options.type,
    {
      type: options.type,
      ...payload,
    },
    {
      jobId: stableJobId,
      ...(enquiryId ? { removeOnComplete: { age: LEAD_JOB_RETENTION_SECONDS } } : {}),
    }
  );

  const acceptedId = job?.id ? String(job.id) : stableJobId;
  if (receiptKey && redisClient.status !== 'end') {
    try {
      await redisClient.set(receiptKey, acceptedId, 'EX', LEAD_RECEIPT_TTL_SECONDS);
    } catch {
      // BullMQ removeOnComplete retention still guards near-term retries if receipt write fails
    }
  }

  return acceptedId;
}

/**
 * Enqueues a notification email to the host when a lead is scheduled.
 * Uses a BullMQ-valid jobId and a durable 30-day receipt written only after enqueue succeeds.
 */
export async function enqueueLeadNotification(lead: LeadEmailDetails) {
  return enqueueEnquiryEmail(
    {
      type: 'lead_notification',
      jobIdPrefix: 'lead',
      receiptPrefix: 'lead_notified',
    },
    lead
  );
}

/**
 * Enqueues a confirmation email to the user who scheduled a verified consultation.
 */
export async function enqueueUserConfirmation(lead: LeadEmailDetails) {
  return enqueueEnquiryEmail(
    {
      type: 'user_confirmation',
      jobIdPrefix: 'confirm',
      receiptPrefix: 'user_confirmed',
    },
    lead
  );
}
