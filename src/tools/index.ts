import crypto from 'crypto';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import {
  consumeVerifiedEmail,
  generateOtp,
  getVerificationGeneration,
  hasDispatchedOtp,
  isEmailVerified,
  markOtpDispatched,
  otpRedisKeys,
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
const OTP_SEND_WINDOW_MS = 10 * 60 * 1000;
const OTP_SEND_MAX_PER_EMAIL = 5;
const emailBookingMutexes = new Map<string, Promise<void>>();
const fallbackBookingClaims = new Map<string, BookingClaimRecord>();
const fallbackRetryGrants = new Map<string, string>();
const otpSendTimestamps = new Map<string, number[]>();

interface BookingClaimRecord {
  enquiryId: string;
  fingerprint: string;
  verificationGen: string;
  persisted: boolean;
  notified: boolean;
  completed: boolean;
  expiresAt: number;
}

// Atomically verify live verification + grant ID and claim the grant for one booking
const CLAIM_BOOKING_LUA = `
  local claimMeta = redis.call('get', KEYS[3])
  if claimMeta then
    return { 'EXISTING', redis.call('get', KEYS[4]) or '' }
  end
  if redis.call('get', KEYS[1]) ~= 'true' then
    return { 'UNVERIFIED', '' }
  end
  local liveGrant = redis.call('get', KEYS[2]) or ''
  if liveGrant == '' or liveGrant ~= ARGV[1] then
    return { 'GRANT_MISMATCH', '' }
  end
  redis.call('set', KEYS[3], ARGV[2], 'EX', tonumber(ARGV[4]))
  redis.call('set', KEYS[4], ARGV[3], 'EX', tonumber(ARGV[4]))
  redis.call('set', KEYS[5], ARGV[1], 'EX', tonumber(ARGV[4]))
  return { 'CLAIMED', ARGV[3] }
`;

// Atomically deduplicate/insert enquiry ID in enquiries:list, trim list, and persist claim checkpoint
const INDEX_ENQUIRY_LUA = `
  redis.call('lrem', KEYS[1], 0, ARGV[1])
  redis.call('lpush', KEYS[1], ARGV[1])
  redis.call('ltrim', KEYS[1], 0, tonumber(ARGV[2]))
  redis.call('set', KEYS[2], ARGV[3], 'EX', tonumber(ARGV[5]))
  redis.call('set', KEYS[3], ARGV[4], 'EX', tonumber(ARGV[5]))
  return 1
`;

function claimStorageKey(normalizedEmail: string, grantId: string): string {
  return `${normalizedEmail}:${grantId}`;
}

function bookingClaimMetaKey(normalizedEmail: string, grantId: string): string {
  return `booking_claim_meta:${normalizedEmail}:${grantId}`;
}

function bookingClaimJsonKey(normalizedEmail: string, grantId: string): string {
  return `booking_claim:${normalizedEmail}:${grantId}`;
}

function bookingRetryKey(normalizedEmail: string, fpHash: string): string {
  return `booking_retry:${normalizedEmail}:${fpHash}`;
}

function hashFingerprint(fingerprint: string): string {
  return crypto.createHash('sha256').update(fingerprint).digest('hex');
}

function buildEnquiryFingerprint(lead: { name: string; phone: string; reason: string }): string {
  return JSON.stringify([lead.name.trim(), lead.phone.trim(), lead.reason.trim()]);
}

function buildBookingClaimMeta(claim: BookingClaimRecord): string {
  const fpHash = hashFingerprint(claim.fingerprint);
  return `${claim.completed ? '1' : '0'}|${claim.verificationGen}|${fpHash}|${claim.enquiryId}`;
}

function remainingClaimTtlSeconds(claim: BookingClaimRecord): number {
  return Math.max(1, Math.min(ENQUIRY_TTL_SECONDS, Math.ceil((claim.expiresAt - Date.now()) / 1000)));
}

function setBoundedEntry<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_FALLBACK_CLAIMS && !map.has(key)) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  } else {
    map.delete(key);
  }
  map.set(key, value);
}

function setFallbackClaim(normalizedEmail: string, claim: BookingClaimRecord): void {
  const key = claimStorageKey(normalizedEmail, claim.verificationGen);
  setBoundedEntry(fallbackBookingClaims, key, claim);
  const retryKey = `${normalizedEmail}:${hashFingerprint(claim.fingerprint)}`;
  if (!claim.completed) {
    setBoundedEntry(fallbackRetryGrants, retryKey, claim.verificationGen);
  } else {
    fallbackRetryGrants.delete(retryKey);
  }
}

async function clearBookingClaimState(
  normalizedEmail: string,
  grantId: string,
  fpHash?: string
): Promise<void> {
  fallbackBookingClaims.delete(claimStorageKey(normalizedEmail, grantId));
  if (fpHash) {
    const retryMapKey = `${normalizedEmail}:${fpHash}`;
    if (fallbackRetryGrants.get(retryMapKey) === grantId) {
      fallbackRetryGrants.delete(retryMapKey);
    }
  }
  const keysToDelete = [
    bookingClaimMetaKey(normalizedEmail, grantId),
    bookingClaimJsonKey(normalizedEmail, grantId),
  ];
  if (fpHash) {
    keysToDelete.push(bookingRetryKey(normalizedEmail, fpHash));
  }
  try {
    await redisClient.del(...keysToDelete);
  } catch {
    // Best-effort cleanup
  }
}

async function saveBookingClaimState(normalizedEmail: string, claim: BookingClaimRecord): Promise<void> {
  const ttl = remainingClaimTtlSeconds(claim);
  const fpHash = hashFingerprint(claim.fingerprint);
  try {
    await redisClient.set(
      bookingClaimMetaKey(normalizedEmail, claim.verificationGen),
      buildBookingClaimMeta(claim),
      'EX',
      ttl
    );
    await redisClient.set(
      bookingClaimJsonKey(normalizedEmail, claim.verificationGen),
      JSON.stringify(claim),
      'EX',
      ttl
    );
    if (claim.completed) {
      await redisClient.del(bookingRetryKey(normalizedEmail, fpHash)).catch(() => {});
      fallbackBookingClaims.delete(claimStorageKey(normalizedEmail, claim.verificationGen));
      fallbackRetryGrants.delete(`${normalizedEmail}:${fpHash}`);
    } else {
      setFallbackClaim(normalizedEmail, claim);
    }
  } catch {
    setFallbackClaim(normalizedEmail, claim);
  }
}

async function loadClaimByGrant(
  normalizedEmail: string,
  grantId: string
): Promise<BookingClaimRecord | null> {
  if (!grantId) return null;
  const now = Date.now();
  const mapKey = claimStorageKey(normalizedEmail, grantId);
  let local = fallbackBookingClaims.get(mapKey) || null;
  if (local && local.expiresAt <= now) {
    fallbackBookingClaims.delete(mapKey);
    local = null;
  }

  let remote: BookingClaimRecord | null = null;
  try {
    const raw = await redisClient.get(bookingClaimJsonKey(normalizedEmail, grantId));
    if (raw) {
      const parsed = JSON.parse(raw) as BookingClaimRecord;
      if (parsed && parsed.expiresAt > now) {
        remote = parsed;
      } else {
        await clearBookingClaimState(normalizedEmail, grantId);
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
      completed: remote.completed || local.completed,
    };
  }
  return remote;
}

async function loadIncompleteClaimByFingerprint(
  normalizedEmail: string,
  fingerprint: string,
  currentGrant: string
): Promise<BookingClaimRecord | null> {
  const fpHash = hashFingerprint(fingerprint);
  let retryGrantId = fallbackRetryGrants.get(`${normalizedEmail}:${fpHash}`) || '';
  try {
    const remoteGrant = await redisClient.get(bookingRetryKey(normalizedEmail, fpHash));
    if (remoteGrant) retryGrantId = remoteGrant;
  } catch {
    // Fall back to local retry pointer
  }

  const candidateGrantId = retryGrantId || currentGrant;
  if (!candidateGrantId) return null;
  const claim = await loadClaimByGrant(normalizedEmail, candidateGrantId);
  if (!claim || claim.completed || claim.fingerprint !== fingerprint) {
    return null;
  }
  return claim;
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

function recordAndCheckOtpRateLimit(normalizedEmail: string): boolean {
  const now = Date.now();
  const windowStart = now - OTP_SEND_WINDOW_MS;
  const recent = (otpSendTimestamps.get(normalizedEmail) || []).filter((ts) => ts > windowStart);
  if (recent.length >= OTP_SEND_MAX_PER_EMAIL) {
    otpSendTimestamps.set(normalizedEmail, recent);
    return false;
  }
  recent.push(now);
  setBoundedEntry(otpSendTimestamps, normalizedEmail, recent);
  return true;
}

/**
 * Clears in-memory pending booking claims and OTP send rate limits (used in isolated tests).
 */
export function clearPendingBookingClaims(): void {
  fallbackBookingClaims.clear();
  fallbackRetryGrants.clear();
  emailBookingMutexes.clear();
  otpSendTimestamps.clear();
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
      const normalizedEmail = email.toLowerCase().trim();
      if (!recordAndCheckOtpRateLimit(normalizedEmail)) {
        log.warn('Blocked OTP dispatch due to per-email rate limit');
        return JSON.stringify({
          status: 'error',
          message: 'Too many verification code requests for this email. Please wait a few minutes before requesting another code.',
          uiAction: null,
        });
      }

      const otp = generateOtp();
      const storedHash = await storeHashedOtp(email, otp);

      let jobId: string | undefined;
      try {
        jobId = await enqueueOtpEmail(email, otp, name);
      } catch (queueError) {
        await rollbackOtpChallenge(email, storedHash).catch(() => {});
        throw queueError;
      }

      // Preserve queue acceptance on Redis errors, but reconcile against active challenge if marker returns false
      let markerPersisted = false;
      let supersededDispatched: boolean | null = null;
      for (let attempt = 0; attempt < 2 && !markerPersisted; attempt++) {
        try {
          const marked = await markOtpDispatched(email, storedHash);
          if (!marked) {
            supersededDispatched = await hasDispatchedOtp(email);
            break;
          }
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

      if (supersededDispatched !== null) {
        if (supersededDispatched) {
          log.done({ status: 'sent', superseded: true, jobId });
          return JSON.stringify({
            status: 'sent',
            superseded: true,
            message: `A newer 6-digit verification code has already been dispatched to ${email}. Please enter the latest code from your email.`,
            uiAction: {
              type: 'otp_input',
              title: 'Enter 6-Digit Verification Code',
              email,
              length: 6,
              placeholder: '123456',
              description: `Please enter the latest 6-digit code sent to ${email}`,
            },
          });
        }

        log.warn('OTP dispatch was superseded before a newer challenge was dispatched', { jobId });
        return JSON.stringify({
          status: 'error',
          message: `Verification code dispatch for ${email} was superseded. Please request a new verification code.`,
          uiAction: null,
        });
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
      const fpHash = hashFingerprint(fingerprint);
      const { verifiedKey, verifiedGenKey } = otpRedisKeys(email);

      return await withEmailBookingLock(normalizedEmail, async () => {
        const verified = await isEmailVerified(email);
        const currentGen = await getVerificationGeneration(email);
        const retryClaim = await loadIncompleteClaimByFingerprint(
          normalizedEmail,
          fingerprint,
          currentGen
        );
        let activeClaim: BookingClaimRecord | null = null;

        // Reconcile/resume incomplete bookings for this fingerprint before returning unverified
        if (retryClaim) {
          if (retryClaim.persisted) {
            const existingEnquiry = await redisClient.get(`enquiry:${retryClaim.enquiryId}`);
            if (existingEnquiry) {
              activeClaim = retryClaim;
            } else {
              await clearBookingClaimState(normalizedEmail, retryClaim.verificationGen, fpHash);
            }
          } else if (verified && currentGen && retryClaim.verificationGen === currentGen) {
            activeClaim = retryClaim;
          } else if (!verified) {
            await clearBookingClaimState(normalizedEmail, retryClaim.verificationGen, fpHash);
          }
        }

        if (!activeClaim && (!verified || !currentGen)) {
          log.done({ status: 'unverified' });
          return JSON.stringify({
            status: 'unverified',
            message: `Email ${email} has not been verified yet. Please request a verification OTP and verify your email before scheduling the meeting.`,
          });
        }

        if (!activeClaim) {
          // Check whether this exact grant already holds a different/completed claim without touching older grants
          const existingGrantClaim = await loadClaimByGrant(normalizedEmail, currentGen);
          if (
            existingGrantClaim &&
            (existingGrantClaim.completed || existingGrantClaim.fingerprint !== fingerprint)
          ) {
            return JSON.stringify({
              status: 'error',
              message: 'This email verification was already claimed by another booking. Please request a new verification code.',
            });
          }

          const attemptClaim = async (): Promise<BookingClaimRecord | string> => {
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
              5,
              verifiedKey,
              verifiedGenKey,
              bookingClaimMetaKey(normalizedEmail, currentGen),
              bookingClaimJsonKey(normalizedEmail, currentGen),
              bookingRetryKey(normalizedEmail, fpHash),
              currentGen,
              buildBookingClaimMeta(candidateClaim),
              JSON.stringify(candidateClaim),
              String(ENQUIRY_TTL_SECONDS)
            )) as [string, string];

            if (claimStatus === 'UNVERIFIED') {
              return JSON.stringify({
                status: 'unverified',
                message: `Email ${email} has not been verified yet. Please request a verification OTP and verify your email before scheduling the meeting.`,
              });
            }
            if (claimStatus === 'GRANT_MISMATCH') {
              return JSON.stringify({
                status: 'error',
                message: 'Email verification grant expired or changed. Please request a new verification code.',
              });
            }
            if (claimStatus === 'EXISTING') {
              const parsedExisting = claimJson ? (JSON.parse(claimJson) as BookingClaimRecord) : null;
              if (!parsedExisting || parsedExisting.expiresAt <= Date.now()) {
                await clearBookingClaimState(normalizedEmail, currentGen, fpHash);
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
                  await clearBookingClaimState(normalizedEmail, currentGen, fpHash);
                  return 'RETRY_CLAIM';
                }
              }
              return parsedExisting;
            }

            setFallbackClaim(normalizedEmail, candidateClaim);
            return candidateClaim;
          };

          let claimResult = await attemptClaim();
          if (claimResult === 'RETRY_CLAIM') {
            claimResult = await attemptClaim();
          }
          if (typeof claimResult === 'string') {
            return claimResult;
          }
          activeClaim = claimResult;
        }

        const enquiryId = activeClaim.enquiryId;

        if (!activeClaim.persisted) {
          const ttl = remainingClaimTtlSeconds(activeClaim);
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
            ttl
          );

          const persistedClaim: BookingClaimRecord = { ...activeClaim, persisted: true };
          await redisClient.eval(
            INDEX_ENQUIRY_LUA,
            3,
            'enquiries:list',
            bookingClaimMetaKey(normalizedEmail, persistedClaim.verificationGen),
            bookingClaimJsonKey(normalizedEmail, persistedClaim.verificationGen),
            enquiryId,
            '999',
            buildBookingClaimMeta(persistedClaim),
            JSON.stringify(persistedClaim),
            String(ttl)
          );

          activeClaim = persistedClaim;
          setFallbackClaim(normalizedEmail, activeClaim);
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
          await consumeVerifiedEmail(email, activeClaim.verificationGen);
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
