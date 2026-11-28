import crypto from 'crypto';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import {
  consumeVerifiedEmail,
  generateOtp,
  getVerificationGeneration,
  isEmailVerified,
  markOtpDispatched,
  recordPendingOtpDispatch,
  rollbackOtpChallenge,
  storeHashedOtp,
  verifyEnteredOtp,
} from '../services/otpService.js';
import { enqueueOtpEmail, enqueueLeadNotification } from '../queues/emailQueue.js';
import { redisClient } from '../services/redisClient.js';
import { createNodeLogger } from '../utils/nodeLogger.js';

const ENQUIRY_TTL_SECONDS = 86400 * 30; // 30 days
const MAX_FALLBACK_CLAIMS = 500;
const emailBookingMutexes = new Map<string, Promise<void>>();
const fallbackBookingClaims = new Map<string, BookingClaimRecord>();

interface BookingClaimRecord {
  enquiryId: string;
  fingerprint: string;
  verificationGen: string;
  persisted: boolean;
  notified: boolean;
  completed: boolean;
  expiresAt: number;
}

// Atomically claim the active email verification grant for one booking before persisting
const CLAIM_BOOKING_LUA = `
  local meta = redis.call('get', KEYS[1])
  if meta then
    local completed, gen = string.match(meta, '^(%d)|([^|]*)|')
    if completed == '0' or gen == ARGV[4] then
      return { 'EXISTING', redis.call('get', KEYS[2]) or '' }
    end
  end
  redis.call('set', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
  redis.call('set', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3]))
  return { 'CLAIMED', ARGV[2] }
`;

function bookingClaimMetaKey(normalizedEmail: string): string {
  return `booking_claim_meta:${normalizedEmail}`;
}

function bookingClaimJsonKey(normalizedEmail: string): string {
  return `booking_claim:${normalizedEmail}`;
}

function buildEnquiryFingerprint(lead: { name: string; phone: string; reason: string }): string {
  return JSON.stringify([lead.name.trim(), lead.phone.trim(), lead.reason.trim()]);
}

function buildBookingClaimMeta(claim: BookingClaimRecord): string {
  const fpHash = crypto.createHash('sha256').update(claim.fingerprint).digest('hex');
  return `${claim.completed ? '1' : '0'}|${claim.verificationGen}|${fpHash}|${claim.enquiryId}`;
}

function remainingClaimTtlSeconds(claim: BookingClaimRecord): number {
  return Math.max(1, Math.min(ENQUIRY_TTL_SECONDS, Math.ceil((claim.expiresAt - Date.now()) / 1000)));
}

function setFallbackClaim(normalizedEmail: string, claim: BookingClaimRecord): void {
  if (
    fallbackBookingClaims.size >= MAX_FALLBACK_CLAIMS &&
    !fallbackBookingClaims.has(normalizedEmail)
  ) {
    const oldest = fallbackBookingClaims.keys().next();
    if (!oldest.done) fallbackBookingClaims.delete(oldest.value);
  } else {
    fallbackBookingClaims.delete(normalizedEmail);
  }
  fallbackBookingClaims.set(normalizedEmail, claim);
}

async function clearBookingClaimState(normalizedEmail: string): Promise<void> {
  fallbackBookingClaims.delete(normalizedEmail);
  try {
    await redisClient.del(bookingClaimMetaKey(normalizedEmail), bookingClaimJsonKey(normalizedEmail));
  } catch {
    // Best-effort cleanup
  }
}

async function saveBookingClaimState(normalizedEmail: string, claim: BookingClaimRecord): Promise<void> {
  const ttl = remainingClaimTtlSeconds(claim);
  try {
    await redisClient.set(bookingClaimMetaKey(normalizedEmail), buildBookingClaimMeta(claim), 'EX', ttl);
    await redisClient.set(bookingClaimJsonKey(normalizedEmail), JSON.stringify(claim), 'EX', ttl);
    if (claim.completed) {
      fallbackBookingClaims.delete(normalizedEmail);
    } else {
      setFallbackClaim(normalizedEmail, claim);
    }
  } catch {
    setFallbackClaim(normalizedEmail, claim);
  }
}

async function loadActiveBookingClaim(normalizedEmail: string): Promise<BookingClaimRecord | null> {
  const now = Date.now();
  let local = fallbackBookingClaims.get(normalizedEmail) || null;
  if (local && local.expiresAt <= now) {
    fallbackBookingClaims.delete(normalizedEmail);
    local = null;
  }

  let remote: BookingClaimRecord | null = null;
  try {
    const raw = await redisClient.get(bookingClaimJsonKey(normalizedEmail));
    if (raw) {
      const parsed = JSON.parse(raw) as BookingClaimRecord;
      if (parsed && parsed.expiresAt > now) {
        remote = parsed;
      } else {
        await clearBookingClaimState(normalizedEmail);
      }
    }
  } catch {
    // Fall back to local claim snapshot when Redis read is unavailable
  }

  if (!remote) return local;
  if (!local) return remote;
  if (local.enquiryId === remote.enquiryId) {
    return {
      ...remote,
      persisted: remote.persisted || local.persisted,
      notified: remote.notified || local.notified,
      completed: remote.completed && local.completed,
    };
  }
  return remote;
}

async function withEmailBookingLock<T>(normalizedEmail: string, fn: () => Promise<T>): Promise<T> {
  const prev = emailBookingMutexes.get(normalizedEmail) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  emailBookingMutexes.set(normalizedEmail, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (emailBookingMutexes.get(normalizedEmail) === chained) {
      emailBookingMutexes.delete(normalizedEmail);
    }
  }
}

/**
 * Clears in-memory pending booking claim fallback cache (used in isolated tests).
 */
export function clearPendingBookingClaims(): void {
  fallbackBookingClaims.clear();
  emailBookingMutexes.clear();
}

/**
 * Tool 1: send_verification_otp
 * Generates a 6-digit OTP, stores it in encrypted/hashed form in Redis,
 * and enqueues the email delivery job to BullMQ.
 */
export const sendVerificationOtpTool = tool(
  async ({ email, name }) => {
    const log = createNodeLogger('Tool:send_verification_otp');
    log.start({ hasName: Boolean(name) });

    try {
      const otp = generateOtp();
      const storedHash = await storeHashedOtp(email, otp);

      let jobId: string | undefined;
      try {
        jobId = await enqueueOtpEmail(email, otp, name);
      } catch (queueError) {
        await rollbackOtpChallenge(email, storedHash).catch(() => {});
        throw queueError;
      }

      // Preserve the queue's accepted result even if Redis marker persistence fails transiently
      let markerPersisted = false;
      for (let attempt = 0; attempt < 2 && !markerPersisted; attempt++) {
        try {
          await markOtpDispatched(email, storedHash);
          markerPersisted = true;
        } catch (markerError: any) {
          if (attempt === 1) {
            recordPendingOtpDispatch(email, storedHash);
            log.warn('OTP job accepted cleanly, but dispatch marker persistence failed; reconciling locally', {
              jobId,
              error: markerError?.message,
            });
          }
        }
      }

      log.done({ status: 'sent', jobId, markerPersisted });
      return JSON.stringify({
        status: 'sent',
        message: `A 6-digit verification code has been dispatched to ${email}. Please enter the code to verify your email. (Note: Valid for 5 minutes).`,
        uiAction: {
          type: 'otp_input',
          title: 'Enter 6-Digit Verification Code',
          email,
          length: 6,
          placeholder: '123456',
          description: `Please enter the 6-digit code sent to ${email}`,
        },
      });
    } catch (error: any) {
      log.fail(error);
      return JSON.stringify({
        status: 'error',
        message: `Failed to dispatch verification OTP: ${error.message}`,
      });
    }
  },
  {
    name: 'send_verification_otp',
    description:
      'Sends a 6-digit OTP email to the user for email verification, and stores the encrypted OTP in Redis. Call this when the user wants to schedule a meeting and needs to verify their email.',
    schema: z.object({
      name: z.string().describe("The user's full name."),
      email: z.string().email().describe("The user's email address to verify."),
    }),
  }
);

/**
 * Tool 3: verify_otp
 * Compares the user-entered OTP against the encrypted/hashed OTP in Redis.
 */
export const verifyOtpTool = tool(
  async ({ email, otp }) => {
    const log = createNodeLogger('Tool:verify_otp');
    log.start({ otpLength: otp.trim().length });

    try {
      const result = await verifyEnteredOtp(email, otp);
      const status = result.success ? 'verified' : 'failed';
      if (result.success) {
        log.done({ status });
      } else {
        log.warn('OTP verification did not match', { status });
      }

      return JSON.stringify({
        status,
        message: result.message,
        uiAction: result.success
          ? null
          : {
              type: 'otp_input',
              title: 'Enter 6-Digit Verification Code',
              email,
              length: 6,
              error: result.message,
            },
      });
    } catch (error: any) {
      log.fail(error);
      return JSON.stringify({
        status: 'error',
        message: `Error during OTP verification: ${error.message}`,
      });
    }
  },
  {
    name: 'verify_otp',
    description:
      'Verifies the 6-digit OTP entered by the user against the encrypted hash in Redis. Call this when the user provides their verification code.',
    schema: z.object({
      email: z.string().email().describe("The user's email address being verified."),
      otp: z.string().describe('The 6-digit OTP entered by the user.'),
    }),
  }
);

/**
 * Tool 4: schedule_enquiry
 * Schedules a meeting/consultation enquiry. Checks if the email is verified in Redis.
 * If verified, persists the enquiry and triggers lead notifications.
 */
export const scheduleEnquiryTool = tool(
  async ({ name, email, phone, reason }) => {
    const log = createNodeLogger('Tool:schedule_enquiry');
    log.start({ hasName: Boolean(name), hasPhone: Boolean(phone), reasonLen: reason.length });

    try {
      if (!name?.trim() || !email?.trim() || !phone?.trim() || !reason?.trim()) {
        log.warn('Blocked enquiry scheduling due to missing required details');
        return JSON.stringify({
          status: 'missing_fields',
          message: 'All details (name, email, phone, and reason) are required to schedule an enquiry.',
        });
      }

      const normalizedEmail = email.toLowerCase().trim();
      const fingerprint = buildEnquiryFingerprint({ name, phone, reason });

      return await withEmailBookingLock(normalizedEmail, async () => {
        const verified = await isEmailVerified(email);
        let existingClaim = await loadActiveBookingClaim(normalizedEmail);
        let activeClaim: BookingClaimRecord | null = null;

        // Reconcile/resume incomplete bookings before returning unverified (including lost consume response)
        if (existingClaim && !existingClaim.completed && existingClaim.fingerprint === fingerprint) {
          if (existingClaim.persisted) {
            const existingEnquiry = await redisClient.get(`enquiry:${existingClaim.enquiryId}`);
            if (existingEnquiry) {
              activeClaim = existingClaim;
            } else {
              await clearBookingClaimState(normalizedEmail);
              existingClaim = null;
            }
          } else if (verified) {
            activeClaim = existingClaim;
          } else {
            await clearBookingClaimState(normalizedEmail);
            existingClaim = null;
          }
        }

        if (!activeClaim && !verified) {
          log.done({ status: 'unverified' });
          return JSON.stringify({
            status: 'unverified',
            message: `Email ${email} has not been verified yet. Please request a verification OTP and verify your email before scheduling the meeting.`,
          });
        }

        if (!activeClaim) {
          if (existingClaim && !existingClaim.completed && existingClaim.fingerprint !== fingerprint) {
            return JSON.stringify({
              status: 'error',
              message: 'A booking is already in progress for this verification. Please retry the original booking or verify a new code.',
            });
          }

          const currentGen = await getVerificationGeneration(email);
          const candidateClaim: BookingClaimRecord = {
            enquiryId: uuidv4(),
            fingerprint,
            verificationGen: currentGen,
            persisted: false,
            notified: false,
            completed: false,
            expiresAt: Date.now() + ENQUIRY_TTL_SECONDS * 1000,
          };

          const [claimStatus, claimJson] = (await redisClient.eval(
            CLAIM_BOOKING_LUA,
            2,
            bookingClaimMetaKey(normalizedEmail),
            bookingClaimJsonKey(normalizedEmail),
            buildBookingClaimMeta(candidateClaim),
            JSON.stringify(candidateClaim),
            String(ENQUIRY_TTL_SECONDS),
            currentGen
          )) as [string, string];

          if (claimStatus === 'EXISTING') {
            const parsedExisting = claimJson ? (JSON.parse(claimJson) as BookingClaimRecord) : null;
            if (!parsedExisting || parsedExisting.expiresAt <= Date.now()) {
              await clearBookingClaimState(normalizedEmail);
              throw new Error('Expired booking claim encountered; please retry.');
            }
            if (parsedExisting.fingerprint !== fingerprint || parsedExisting.completed) {
              return JSON.stringify({
                status: 'error',
                message: 'This email verification was already claimed by another booking. Please request a new verification code.',
              });
            }
            if (parsedExisting.persisted) {
              const existingEnquiry = await redisClient.get(`enquiry:${parsedExisting.enquiryId}`);
              if (!existingEnquiry) {
                await clearBookingClaimState(normalizedEmail);
                const freshClaim: BookingClaimRecord = { ...candidateClaim, enquiryId: uuidv4() };
                await saveBookingClaimState(normalizedEmail, freshClaim);
                activeClaim = freshClaim;
              } else {
                activeClaim = parsedExisting;
              }
            } else {
              activeClaim = parsedExisting;
            }
          } else {
            activeClaim = candidateClaim;
            setFallbackClaim(normalizedEmail, activeClaim);
          }
        }

        const enquiryId = activeClaim.enquiryId;

        if (!activeClaim.persisted) {
          const enquiryData = {
            id: enquiryId,
            name: name.trim(),
            email: email.trim(),
            phone: phone.trim(),
            reason: reason.trim(),
            createdAt: new Date().toISOString(),
            status: 'confirmed',
          };

          await redisClient.set(
            `enquiry:${enquiryId}`,
            JSON.stringify(enquiryData),
            'EX',
            remainingClaimTtlSeconds(activeClaim)
          );

          // Add to enquiries list (bounded to latest 1000 enquiries)
          await redisClient.lpush('enquiries:list', enquiryId);
          await redisClient.ltrim('enquiries:list', 0, 999);

          activeClaim = { ...activeClaim, persisted: true };
          await saveBookingClaimState(normalizedEmail, activeClaim);
        }

        if (!activeClaim.notified) {
          try {
            await enqueueLeadNotification({
              enquiryId,
              name: name.trim(),
              email: email.trim(),
              phone: phone.trim(),
              reason: reason.trim(),
            });
          } catch (notifyError: any) {
            log.fail(notifyError, { step: 'enqueue_lead_notification', enquiryId });
            return JSON.stringify({
              status: 'error',
              enquiryId,
              message: `Failed to enqueue lead notification: ${notifyError.message}`,
            });
          }

          activeClaim = { ...activeClaim, notified: true };
          await saveBookingClaimState(normalizedEmail, activeClaim);
        }

        try {
          await consumeVerifiedEmail(email);
        } catch (consumeError: any) {
          setFallbackClaim(normalizedEmail, activeClaim);
          log.fail(consumeError, { step: 'consume_verified_email', enquiryId });
          return JSON.stringify({
            status: 'error',
            enquiryId,
            message: `Failed to finalize verification consumption: ${consumeError.message}`,
          });
        }

        activeClaim = { ...activeClaim, completed: true };
        await saveBookingClaimState(normalizedEmail, activeClaim);

        log.done({ status: 'confirmed', enquiryId });
        return JSON.stringify({
          status: 'confirmed',
          enquiryId,
          message: `Enquiry successfully scheduled! Vyshnav P C will get in touch with you at ${email} / ${phone} within 24 hours.`,
          uiAction: null,
        });
      });
    } catch (error: any) {
      log.fail(error);
      return JSON.stringify({
        status: 'error',
        message: `Failed to schedule enquiry: ${error.message}`,
      });
    }
  },
  {
    name: 'schedule_enquiry',
    description:
      'Finalizes and schedules the meeting / get-in-touch enquiry after email verification. Requires name, email, phone, and reason.',
    schema: z.object({
      name: z.string().describe('Full name of the user.'),
      email: z.string().email().describe('Verified email address of the user.'),
      phone: z.string().describe('Contact phone number of the user.'),
      reason: z.string().describe('Reason for the meeting or project details.'),
    }),
  }
);

export const agentTools = [
  sendVerificationOtpTool,
  verifyOtpTool,
  scheduleEnquiryTool,
];
