import { Worker, Job } from 'bullmq';
import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config/index.js';
import { createRedisConnection, REDIS_KEY_PREFIX } from '../services/redisClient.js';
import { clearOtpDispatchForJob, hashOtp, markOtpDispatched } from '../services/otpService.js';
import { decryptOtpPayload, EmailJobData } from '../queues/emailQueue.js';
import {
  buildLeadNotificationEmail,
  buildOtpEmail,
  buildUserConfirmationEmail,
} from './emailTemplates.js';

let transporterPromise: Promise<Transporter> | null = null;

async function createTransporter(): Promise<Transporter> {
  if (config.smtp.host && config.smtp.user) {
    const smtpTransporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: {
        user: config.smtp.user,
        pass: config.smtp.pass,
      },
    });
    console.log('[EmailWorker] Configured production SMTP transport.');
    return smtpTransporter;
  }

  try {
    const testAccount = await nodemailer.createTestAccount();
    const etherealTransporter = nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass,
      },
    });
    console.log(`[EmailWorker] Using Ethereal test account: ${testAccount.user}`);
    return etherealTransporter;
  } catch {
    console.log('[EmailWorker] Using JSON logging fallback transport.');
    return nodemailer.createTransport({ jsonTransport: true });
  }
}

async function getTransporter(): Promise<Transporter> {
  if (!transporterPromise) {
    transporterPromise = createTransporter().catch((err) => {
      transporterPromise = null;
      throw err;
    });
  }
  return transporterPromise;
}

/**
 * Processes one email job from BullMQ (decrypts OTP or renders lead notification email).
 */
export async function processEmailJob(
  data: EmailJobData,
  mailer: Transporter,
  jobId?: string
): Promise<{ messageId?: string; email?: string }> {
  console.log(`[EmailWorker] Processing job ${jobId ?? 'unknown'} (type: ${data.type})...`);

  if (data.type === 'otp_email') {
    const { email, name, encryptedOtp } = data;
    const otp = decryptOtpPayload(encryptedOtp);
    const template = buildOtpEmail({ name, otp });
    const info = await mailer.sendMail({
      from: config.smtp.from,
      to: email,
      ...template,
    });

    await markOtpDispatched(email, hashOtp(email, otp)).catch(() => {});

    console.log(`[EmailWorker] OTP email delivered to ${email}. Message ID: ${info.messageId}`);
    const previewUrl = nodemailer.getTestMessageUrl(info);
    if (previewUrl) {
      console.log(`[EmailWorker] Ethereal Preview URL: ${previewUrl}`);
    }
    if (config.nodeEnv === 'development') {
      console.log(`[DEV ONLY] OTP for ${email}: >>> ${otp} <<<`);
    }
    return { messageId: info.messageId, email };
  }

  if (data.type === 'lead_notification') {
    const template = buildLeadNotificationEmail(data);
    const info = await mailer.sendMail({
      from: config.smtp.from,
      to: config.hostEmail,
      ...template,
    });

    console.log(`[EmailWorker] Lead notification delivered to host (${config.hostEmail}).`);
    return { messageId: info.messageId };
  }

  if (data.type === 'user_confirmation') {
    const template = buildUserConfirmationEmail(data);
    const info = await mailer.sendMail({
      from: config.smtp.from,
      to: data.email,
      ...template,
    });

    console.log(`[EmailWorker] Confirmation email delivered to user (${data.email}).`);
    return { messageId: info.messageId, email: data.email };
  }

  throw new Error('Unknown job data type');
}

export function startEmailWorker(): Worker<EmailJobData> {
  const connection = createRedisConnection();

  const worker = new Worker<EmailJobData>(
    'email-queue',
    async (job: Job<EmailJobData>) => {
      const mailer = await getTransporter();
      return await processEmailJob(job.data, mailer, job.id ? String(job.id) : undefined);
    },
    {
      connection,
      prefix: REDIS_KEY_PREFIX,
      concurrency: 5,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(`[EmailWorker] Job ${job?.id} failed: ${err.message}`);
    const maxAttempts = job?.opts?.attempts ?? 1;
    if (job?.data?.type === 'otp_email' && job.attemptsMade >= maxAttempts) {
      void clearOtpDispatchForJob(job.data.email, job.id ? String(job.id) : undefined).catch(() => {});
    }
  });

  return worker;
}

if (process.argv[1]?.includes('emailWorker')) {
  console.log('[EmailWorker] Starting standalone BullMQ email worker...');
  const worker = startEmailWorker();

  const shutdown = async () => {
    console.log('[EmailWorker] Shutting down worker gracefully...');
    await worker.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
