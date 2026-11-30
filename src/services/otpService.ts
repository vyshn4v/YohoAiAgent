import crypto from 'crypto';
import { config } from '../config/index.js';
import { emailQueue, otpJobIdFromHash } from '../queues/emailQueue.js';
import { redisClient, redisKey } from './redisClient.js';

const OTP_TTL_SECONDS = 300; // 5 minutes
const VERIFIED_TTL_SECONDS = 3600; // 1 hour
const VERIFIED_GEN_TTL_SECONDS = 86400 * 30; // Match 30-day booking claim lifetime
const RECENT_CONSUMED_TTL_SECONDS = 10; // Grace window so concurrent replay does not wipe verified status
const MAX_ATTEMPTS = 5;

// Atomically write replacement OTP challenge, reset attempt counter, and clear prior state
const STORE_OTP_LUA = `
  redis.call('set', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
  redis.call('set', KEYS[2], '0', 'EX', tonumber(ARGV[2]))
  redis.call('del', KEYS[3], KEYS[4], KEYS[5])
  return 1
`;

// Atomically bind dispatch marker to the active OTP challenge hash
const MARK_OTP_DISPATCHED_LUA = `
  if redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
  end
  redis.call('set', KEYS[2], ARGV[1], 'EX', tonumber(ARGV[2]))
  return 1
`;

// Atomically read active challenge hash and increment attempts so invalidated challenges cannot proceed
const VERIFY_OTP_STATE_LUA = `
  local storedHash = redis.call('get', KEYS[1])
  if not storedHash then
    local recentlyVerified = redis.call('get', KEYS[5]) or ''
    local observedGen = redis.call('get', KEYS[6]) or ''
    return { 'MISSING', recentlyVerified, observedGen }
  end
  local attempts = redis.call('incr', KEYS[2])
  if attempts == 1 then
    local ttl = redis.call('pttl', KEYS[1])
    if ttl > 0 then
      redis.call('pexpire', KEYS[2], ttl)
    end
  end
  if attempts > tonumber(ARGV[1]) then
    redis.call('del', KEYS[1], KEYS[2], KEYS[3], KEYS[4])
    return { 'EXHAUSTED', '', tostring(attempts) }
  end
  return { 'ACTIVE', storedHash, tostring(attempts) }
`;

// Atomically consume an active OTP only if its hash still matches and record a unique grant ID
export const CONSUME_OTP_LUA = `
  if redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
  end
  redis.call('del', KEYS[1], KEYS[2], KEYS[4])
  redis.call('set', KEYS[3], 'true', 'EX', tonumber(ARGV[2]))
  redis.call('set', KEYS[5], ARGV[1], 'EX', tonumber(ARGV[3]))
  if ARGV[5] and ARGV[5] ~= '' then
    redis.call('set', KEYS[6], ARGV[5], 'EX', tonumber(ARGV[4]))
  else
    redis.call('incr', KEYS[6])
    redis.call('expire', KEYS[6], tonumber(ARGV[4]))
  end
  return 1
`;

// Atomically consume verified keys only if Redis still holds this booking's verification grant ID
const CONSUME_VERIFIED_IF_GRANT_LUA = `
  local currentGrant = redis.call('get', KEYS[3]) or ''
  if currentGrant == '' or currentGrant ~= ARGV[1] then
    return 0
  end
  redis.call('del', KEYS[1], KEYS[2])
  return 1
`;

// Conditionally clear verifiedKey only if its verification generation matches the observed state
const CLEAR_VERIFIED_IF_GEN_LUA = `
  local currentGen = redis.call('get', KEYS[2]) or ''
  if currentGen ~= ARGV[1] then
    return 0
  end
  redis.call('del', KEYS[1], KEYS[3])
  return 1
`;

// Clear verified/challenge keys on wrong OTP only while the same challenge remains active
const FAIL_OTP_ATTEMPT_LUA = `
  if redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
  end
  redis.call('del', KEYS[3])
  if ARGV[2] == '1' then
    redis.call('del', KEYS[1], KEYS[2], KEYS[4])
  end
  return 1
`;

const ROLLBACK_OTP_LUA = `
  if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1], KEYS[2], KEYS[3])
  end
  return 0
`;

export function otpRedisKeys(email: string) {
  const normalizedEmail = email.toLowerCase().trim();
  return {
    normalizedEmail,
    otpKey: redisKey(`otp:${normalizedEmail}`),
    attemptsKey: redisKey(`otp_attempts:${normalizedEmail}`),
    verifiedKey: redisKey(`verified_email:${normalizedEmail}`),
    dispatchedKey: redisKey(`otp_dispatched:${normalizedEmail}`),
    recentlyVerifiedKey: redisKey(`otp_recent:${normalizedEmail}`),
    verifiedGenKey: redisKey(`verified_gen:${normalizedEmail}`),
  };
}

function hashesMatchConstantTime(expectedHex: string, actualHex: string): boolean {
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  return expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Generates a cryptographically secure 6-digit numeric OTP.
 */
export function generateOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

/**
 * Encrypts/hashes the OTP using HMAC-SHA256 with email-specific salt.
 */
export function hashOtp(email: string, otp: string): string {
  const normalizedEmail = email.toLowerCase().trim();
  return crypto
    .createHmac('sha256', config.otpSecret)
    .update(`${normalizedEmail}:${otp}`)
    .digest('hex');
}

/**
 * Atomically stores a replacement hashed OTP, resets attempt counter, and clears prior verification/dispatch markers.
 */
export async function storeHashedOtp(email: string, otp: string): Promise<string> {
  const { normalizedEmail, otpKey, attemptsKey, verifiedKey, dispatchedKey, recentlyVerifiedKey } =
    otpRedisKeys(email);
  const hashed = hashOtp(normalizedEmail, otp);

  await redisClient.eval(
    STORE_OTP_LUA,
    5,
    otpKey,
    attemptsKey,
    verifiedKey,
    dispatchedKey,
    recentlyVerifiedKey,
    hashed,
    String(OTP_TTL_SECONDS)
  );

  return hashed;
}

/**
 * Atomically records that this active OTP challenge hash was queued for delivery.
 */
export async function markOtpDispatched(email: string, hashedOtp: string): Promise<boolean> {
  const { otpKey, dispatchedKey } = otpRedisKeys(email);
  const updated = await redisClient.eval(
    MARK_OTP_DISPATCHED_LUA,
    2,
    otpKey,
    dispatchedKey,
    hashedOtp,
    String(OTP_TTL_SECONDS)
  );
  return Number(updated) === 1;
}

/**
 * Removes an unsent OTP challenge only if it still holds the failed dispatch's hash.
 */
export async function rollbackOtpChallenge(email: string, hashedOtp: string): Promise<void> {
  const { otpKey, attemptsKey, dispatchedKey } = otpRedisKeys(email);
  await redisClient.eval(ROLLBACK_OTP_LUA, 3, otpKey, attemptsKey, dispatchedKey, hashedOtp);
}

/**
 * Compares user-entered OTP against the encrypted/hashed form in Redis using atomic state/attempt transitions.
 */
export async function verifyEnteredOtp(
  email: string,
  enteredOtp: string
): Promise<{ success: boolean; message: string }> {
  const {
    normalizedEmail,
    otpKey,
    attemptsKey,
    verifiedKey,
    dispatchedKey,
    recentlyVerifiedKey,
    verifiedGenKey,
  } = otpRedisKeys(email);

  const [state, storedHashOrRecent, thirdField] = (await redisClient.eval(
    VERIFY_OTP_STATE_LUA,
    6,
    otpKey,
    attemptsKey,
    verifiedKey,
    dispatchedKey,
    recentlyVerifiedKey,
    verifiedGenKey,
    String(MAX_ATTEMPTS)
  )) as [string, string, string];

  const enteredHash = hashOtp(normalizedEmail, enteredOtp.trim());

  if (state === 'MISSING') {
    const isRecentSameCode =
      Boolean(storedHashOrRecent) && hashesMatchConstantTime(storedHashOrRecent, enteredHash);
    if (!isRecentSameCode) {
      await redisClient.eval(
        CLEAR_VERIFIED_IF_GEN_LUA,
        3,
        verifiedKey,
        verifiedGenKey,
        recentlyVerifiedKey,
        thirdField || ''
      );
    }
    return {
      success: false,
      message: 'No active OTP found or it has expired. Please request a new verification code.',
    };
  }

  if (state === 'EXHAUSTED') {
    return {
      success: false,
      message: 'Too many incorrect attempts. For security, your OTP was invalidated. Please request a new code.',
    };
  }

  const storedHash = storedHashOrRecent;
  const attempts = Number(thirdField);
  const isMatch = hashesMatchConstantTime(storedHash, enteredHash);

  if (!isMatch) {
    const exhausted = attempts >= MAX_ATTEMPTS;
    await redisClient.eval(
      FAIL_OTP_ATTEMPT_LUA,
      4,
      otpKey,
      attemptsKey,
      verifiedKey,
      dispatchedKey,
      storedHash,
      exhausted ? '1' : '0'
    );

    const remaining = MAX_ATTEMPTS - attempts;
    if (remaining <= 0) {
      return {
        success: false,
        message: 'Too many incorrect attempts. For security, your OTP was invalidated. Please request a new code.',
      };
    }
    return {
      success: false,
      message: `Invalid code. ${remaining} attempt(s) remaining.`,
    };
  }

  const grantId = crypto.randomUUID();
  const consumed = await redisClient.eval(
    CONSUME_OTP_LUA,
    6,
    otpKey,
    attemptsKey,
    verifiedKey,
    dispatchedKey,
    recentlyVerifiedKey,
    verifiedGenKey,
    storedHash,
    String(VERIFIED_TTL_SECONDS),
    String(RECENT_CONSUMED_TTL_SECONDS),
    String(VERIFIED_GEN_TTL_SECONDS),
    grantId
  );

  if (Number(consumed) !== 1) {
    return {
      success: false,
      message: 'No active OTP found or it has expired. Please request a new verification code.',
    };
  }

  return {
    success: true,
    message: 'Email successfully verified! You may now finalize your meeting enquiry.',
  };
}

/**
 * Checks if an active (unexpired) OTP currently exists for this email.
 */
export async function hasActiveOtp(email: string): Promise<boolean> {
  try {
    const { otpKey } = otpRedisKeys(email);
    const val = await redisClient.get(otpKey);
    return Boolean(val);
  } catch {
    return false;
  }
}

/**
 * Clears the dispatch marker only when it still corresponds to the given failed OTP job ID.
 */
export async function clearOtpDispatchForJob(email: string, jobId?: string): Promise<void> {
  const { otpKey, dispatchedKey } = otpRedisKeys(email);
  const currentOtpHash = await redisClient.get(otpKey);
  if (!currentOtpHash) {
    return;
  }
  if (!jobId || otpJobIdFromHash(currentOtpHash) === jobId) {
    await redisClient.del(dispatchedKey);
  }
}

/**
 * Checks if an active OTP exists AND its hash was dispatched (reconciling via BullMQ Redis job state if needed).
 */
export async function hasDispatchedOtp(email: string): Promise<boolean> {
  try {
    const { otpKey, dispatchedKey } = otpRedisKeys(email);
    const [otpHash, dispatchedHash] = await Promise.all([
      redisClient.get(otpKey),
      redisClient.get(dispatchedKey),
    ]);
    if (!otpHash) {
      return false;
    }
    const queuedJob = await emailQueue.getJob(otpJobIdFromHash(otpHash)).catch(() => null);
    const jobFailed =
      queuedJob && typeof queuedJob.isFailed === 'function'
        ? await queuedJob.isFailed().catch(() => false)
        : false;
    if (jobFailed) {
      return false;
    }
    if (dispatchedHash && otpHash === dispatchedHash) {
      return true;
    }
    if (!queuedJob) {
      return false;
    }
    try {
      const marked = await markOtpDispatched(email, otpHash);
      if (marked) {
        return true;
      }
      const [latestOtpHash, latestDispatchedHash] = await Promise.all([
        redisClient.get(otpKey),
        redisClient.get(dispatchedKey),
      ]);
      return Boolean(
        latestOtpHash && latestDispatchedHash && latestOtpHash === latestDispatchedHash
      );
    } catch {
      // BullMQ Redis confirms this challenge job was accepted even if marker write fails transiently
      return true;
    }
  } catch {
    return false;
  }
}

/**
 * Checks if an email has already been verified in Redis.
 */
export async function isEmailVerified(email: string): Promise<boolean> {
  const { verifiedKey } = otpRedisKeys(email);
  const val = await redisClient.get(verifiedKey);
  return val === 'true';
}

/**
 * Clears verified status in Redis. When expectedGrantId is provided, consumes only if it
 * still matches the live verification grant ID (otherwise leaves newer/missing grants untouched).
 */
export async function consumeVerifiedEmail(
  email: string,
  expectedGrantId?: string
): Promise<boolean> {
  const { verifiedKey, recentlyVerifiedKey, verifiedGenKey } = otpRedisKeys(email);
  if (expectedGrantId !== undefined) {
    if (!expectedGrantId) {
      return false;
    }
    const consumed = await redisClient.eval(
      CONSUME_VERIFIED_IF_GRANT_LUA,
      3,
      verifiedKey,
      recentlyVerifiedKey,
      verifiedGenKey,
      expectedGrantId
    );
    return Number(consumed) === 1;
  }
  await redisClient.del(verifiedKey, recentlyVerifiedKey);
  return true;
}

/**
 * Reads the current verification generation/grant ID for fencing booking claims.
 */
export async function getVerificationGeneration(email: string): Promise<string> {
  const { verifiedGenKey } = otpRedisKeys(email);
  return (await redisClient.get(verifiedGenKey)) || '';
}

/**
 * Helper to manually mark email as verified (e.g. for testing / mocking).
 */
export async function markEmailVerified(email: string): Promise<string> {
  const { verifiedKey, verifiedGenKey } = otpRedisKeys(email);
  const grantId = crypto.randomUUID();
  await redisClient.set(verifiedKey, 'true', 'EX', VERIFIED_TTL_SECONDS);
  await redisClient.set(verifiedGenKey, grantId, 'EX', VERIFIED_GEN_TTL_SECONDS);
  return grantId;
}
