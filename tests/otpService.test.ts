import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Redis } from 'ioredis';
import { emailQueue, otpJobIdFromHash } from '../src/queues/emailQueue.js';
import {
  clearOtpDispatchForJob,
  CONSUME_OTP_LUA,
  consumeVerifiedEmail,
  generateOtp,
  getVerificationGeneration,
  hashOtp,
  hasDispatchedOtp,
  isEmailVerified,
  markEmailVerified,
  markOtpDispatched,
  storeHashedOtp,
  verifyEnteredOtp,
} from '../src/services/otpService.js';
import { redisClient, redisKey } from '../src/services/redisClient.js';

describe('OTP Service', () => {
  const testEmail = 'client@example.com';
  const redisStore = new Map<string, string>();
  let evalSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    redisStore.clear();

    vi.spyOn(redisClient, 'set').mockImplementation(async (key: any, val: any) => {
      redisStore.set(key, String(val));
      return 'OK' as any;
    });

    vi.spyOn(redisClient, 'get').mockImplementation(async (key: any) => {
      return redisStore.get(key) || null;
    });

    vi.spyOn(redisClient, 'del').mockImplementation(async (...keys: any[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (redisStore.delete(String(k))) deleted++;
      }
      return deleted as any;
    });

    vi.spyOn(redisClient, 'incr').mockImplementation(async (key: any) => {
      const current = parseInt(redisStore.get(key) || '0', 10);
      const next = current + 1;
      redisStore.set(key, String(next));
      return next as any;
    });

    evalSpy = vi.spyOn(redisClient, 'eval').mockImplementation(async (script: any, numKeys: any, ...rest: any[]) => {
      const s = String(script);
      const keyCount = Number(numKeys);
      const keys = rest.slice(0, keyCount).map(String);
      const args = rest.slice(keyCount).map(String);

      // Simulate Redis single-threaded atomic Lua execution across synchronous store operations
      if (keyCount === 5 && s.includes("'0'")) {
        const [otpKey, attemptsKey, verifiedKey, dispatchedKey, recentlyVerifiedKey] = keys;
        const [hashed] = args;
        redisStore.set(otpKey, hashed);
        redisStore.set(attemptsKey, '0');
        redisStore.delete(verifiedKey);
        redisStore.delete(dispatchedKey);
        redisStore.delete(recentlyVerifiedKey);
        return 1 as any;
      }

      if (keyCount === 2) {
        const [otpKey, dispatchedKey] = keys;
        const [hashedOtp] = args;
        if (redisStore.get(otpKey) !== hashedOtp) {
          return 0 as any;
        }
        redisStore.set(dispatchedKey, hashedOtp);
        return 1 as any;
      }

      if (s.includes("'EXHAUSTED'")) {
        const [otpKey, attemptsKey, verifiedKey, dispatchedKey, recentlyVerifiedKey, verifiedGenKey] = keys;
        const maxAttempts = Number(args[0]);
        const storedHash = redisStore.get(otpKey);
        if (!storedHash) {
          return [
            'MISSING',
            redisStore.get(recentlyVerifiedKey) || '',
            redisStore.get(verifiedGenKey) || '',
          ] as any;
        }
        const attempts = parseInt(redisStore.get(attemptsKey) || '0', 10) + 1;
        redisStore.set(attemptsKey, String(attempts));
        if (attempts > maxAttempts) {
          redisStore.delete(otpKey);
          redisStore.delete(attemptsKey);
          redisStore.delete(verifiedKey);
          redisStore.delete(dispatchedKey);
          return ['EXHAUSTED', '', String(attempts)] as any;
        }
        return ['ACTIVE', storedHash, String(attempts)] as any;
      }

      if (s.includes("'true'") && keyCount === 6) {
        const [otpKey, attemptsKey, verifiedKey, dispatchedKey, recentlyVerifiedKey, verifiedGenKey] = keys;
        const [expectedHash, _vTtl, _rTtl, _gTtl, grantId] = args;
        if (redisStore.get(otpKey) !== expectedHash) {
          return 0 as any;
        }
        redisStore.delete(otpKey);
        redisStore.delete(attemptsKey);
        redisStore.delete(dispatchedKey);
        redisStore.set(verifiedKey, 'true');
        redisStore.set(recentlyVerifiedKey, expectedHash);
        const nextGen = parseInt(redisStore.get(verifiedGenKey) || '0', 10) + 1;
        redisStore.set(verifiedGenKey, grantId || String(nextGen));
        return 1 as any;
      }

      if (keyCount === 3 && s.includes('currentGrant')) {
        const [verifiedKey, recentlyVerifiedKey, verifiedGenKey] = keys;
        const [expectedGrant] = args;
        const currentGrant = redisStore.get(verifiedGenKey) || '';
        if (!currentGrant || currentGrant !== expectedGrant) {
          return 0 as any;
        }
        redisStore.delete(verifiedKey);
        redisStore.delete(recentlyVerifiedKey);
        return 1 as any;
      }

      if (keyCount === 3 && s.includes('currentGen')) {
        const [verifiedKey, verifiedGenKey, recentlyVerifiedKey] = keys;
        const [observedGen] = args;
        const currentGen = redisStore.get(verifiedGenKey) || '';
        if (currentGen !== observedGen) {
          return 0 as any;
        }
        redisStore.delete(verifiedKey);
        redisStore.delete(recentlyVerifiedKey);
        return 1 as any;
      }

      if (keyCount === 4 && s.includes("ARGV[2] == '1'")) {
        const [otpKey, attemptsKey, verifiedKey, dispatchedKey] = keys;
        const [expectedHash, clearChallenge] = args;
        if (redisStore.get(otpKey) !== expectedHash) {
          return 0 as any;
        }
        redisStore.delete(verifiedKey);
        if (clearChallenge === '1') {
          redisStore.delete(otpKey);
          redisStore.delete(attemptsKey);
          redisStore.delete(dispatchedKey);
        }
        return 1 as any;
      }

      if (keyCount === 3) {
        const [otpKey, attemptsKey, dispatchedKey] = keys;
        const [expectedHash] = args;
        if (redisStore.get(otpKey) === expectedHash) {
          redisStore.delete(otpKey);
          redisStore.delete(attemptsKey);
          redisStore.delete(dispatchedKey);
          return 3 as any;
        }
        return 0 as any;
      }

      throw new Error(`Unexpected Lua script in otpService.test.ts: ${s}`);
    });
  });

  it('should generate a 6-digit numeric OTP', () => {
    const otp = generateOtp();
    expect(otp).toMatch(/^\d{6}$/);
    expect(otp.length).toBe(6);
  });

  it('should generate deterministic hash for the same email and OTP', () => {
    const hash1 = hashOtp(testEmail, '123456');
    const hash2 = hashOtp(testEmail, '123456');
    const hashDifferent = hashOtp(testEmail, '654321');

    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hashDifferent);
    expect(hash1).not.toBe('123456'); // Never plaintext
  });

  it('should store encrypted OTP in Redis', async () => {
    const otp = '987654';
    const hash = await storeHashedOtp(testEmail, otp);

    expect(redisStore.has(redisKey(`otp:${testEmail}`))).toBe(true);
    expect(redisStore.get(redisKey(`otp:${testEmail}`))).toBe(hash);
    expect(redisStore.get(redisKey(`otp:${testEmail}`))).not.toBe(otp);
  });

  it('should successfully verify correct OTP and mark email as verified', async () => {
    const otp = '456789';
    await storeHashedOtp(testEmail, otp);

    const result = await verifyEnteredOtp(testEmail, otp);
    expect(result.success).toBe(true);
    expect(result.message).toContain('successfully verified');

    // OTP keys should be cleaned up
    expect(redisStore.has(redisKey(`otp:${testEmail}`))).toBe(false);

    // Email should be marked as verified
    const isVerified = await isEmailVerified(testEmail);
    expect(isVerified).toBe(true);
  });

  it('should reject invalid OTP and increment attempt counter', async () => {
    const otp = '112233';
    await storeHashedOtp(testEmail, otp);

    const result = await verifyEnteredOtp(testEmail, '999999');
    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid code');

    const isVerified = await isEmailVerified(testEmail);
    expect(isVerified).toBe(false);
  });

  it('should reject verification if OTP does not exist or has expired', async () => {
    const result = await verifyEnteredOtp('unknown@example.com', '123456');
    expect(result.success).toBe(false);
    expect(result.message).toContain('No active OTP found or it has expired');
  });

  it('allows only one request to redeem the correct OTP when synchronized requests race', async () => {
    const otp = '778899';
    await storeHashedOtp(testEmail, otp);

    let gateOpen!: () => void;
    const startGate = new Promise<void>((resolve) => {
      gateOpen = resolve;
    });

    const workers = Array.from({ length: 5 }, async () => {
      await startGate;
      return verifyEnteredOtp(testEmail, otp);
    });
    gateOpen();
    const results = await Promise.all(workers);

    const successes = results.filter((r) => r.success);
    const failures = results.filter((r) => !r.success);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(4);
    expect(redisStore.has(redisKey(`otp:${testEmail}`))).toBe(false);
    expect(await isEmailVerified(testEmail)).toBe(true);
  });

  it('prevents an in-flight valid attempt from succeeding once OTP invalidation occurs', async () => {
    const otp = '246810';
    await storeHashedOtp(testEmail, otp);

    const baseEval = evalSpy.getMockImplementation()!;
    let releaseValidConsume!: () => void;
    const validConsumeGate = new Promise<void>((resolve) => {
      releaseValidConsume = resolve;
    });
    let pauseNextConsume = true;

    evalSpy.mockImplementation(async (...args: any[]) => {
      const script = String(args[0]);
      if (pauseNextConsume && script.includes("'true'")) {
        pauseNextConsume = false;
        await validConsumeGate;
      }
      return baseEval(...(args as [any]));
    });

    const inFlightValid = verifyEnteredOtp(testEmail, otp);
    for (let i = 0; i < 4; i++) {
      const bad = await verifyEnteredOtp(testEmail, '000000');
      expect(bad.success).toBe(false);
    }

    releaseValidConsume();
    const res = await inFlightValid;
    expect(res.success).toBe(false);
    expect(redisStore.has(redisKey(`otp:${testEmail}`))).toBe(false);
  });

  it('should invalidate OTP after 5 failed attempts even under parallel verification requests', async () => {
    const otp = '778899';
    await storeHashedOtp(testEmail, otp);

    const parallelResults = await Promise.all(
      Array.from({ length: 8 }, () => verifyEnteredOtp(testEmail, '000000'))
    );

    expect(parallelResults.every((r) => !r.success)).toBe(true);
    const invalidCodeResponses = parallelResults.filter((r) =>
      r.message.includes('Invalid code.')
    );
    const invalidated = parallelResults.filter((r) =>
      r.message.includes('Too many incorrect attempts')
    );
    const postInvalidationRejections = parallelResults.filter(
      (r) =>
        r.message.includes('Too many incorrect attempts') ||
        r.message.includes('No active OTP found')
    );
    expect(invalidCodeResponses).toHaveLength(4);
    expect(invalidated.length).toBeGreaterThanOrEqual(1);
    expect(postInvalidationRejections.length).toBeGreaterThanOrEqual(4);
    expect(redisStore.has(redisKey(`otp:${testEmail}`))).toBe(false);

    const lateValidAttempt = await verifyEnteredOtp(testEmail, otp);
    expect(lateValidAttempt.success).toBe(false);
  });

  it('clears previously verified status when an OTP attempt fails or is consumed', async () => {
    await markEmailVerified(testEmail);
    expect(await isEmailVerified(testEmail)).toBe(true);

    // Failed OTP check (no active OTP / wrong OTP) clears verified_email
    const failed = await verifyEnteredOtp(testEmail, '123456');
    expect(failed.success).toBe(false);
    expect(await isEmailVerified(testEmail)).toBe(false);

    // Explicitly consuming verified status after booking clears both verified and recently-consumed keys
    await markEmailVerified(testEmail);
    await consumeVerifiedEmail(testEmail);
    expect(await isEmailVerified(testEmail)).toBe(false);
  });

  it('atomically prevents stale dispatch markers and resets attempt counter on resend', async () => {
    const firstHash = await storeHashedOtp(testEmail, '111111');
    const failedOnce = await verifyEnteredOtp(testEmail, '000000');
    expect(failedOnce.message).toContain('4 attempt(s) remaining');

    // Resending overwrites challenge, clears old attempts, and rejects stale dispatch marker write
    const secondHash = await storeHashedOtp(testEmail, '222222');
    expect(await markOtpDispatched(testEmail, firstHash)).toBe(false);
    expect(await hasDispatchedOtp(testEmail)).toBe(false);

    expect(await markOtpDispatched(testEmail, secondHash)).toBe(true);
    expect(await hasDispatchedOtp(testEmail)).toBe(true);

    const firstFailedAfterResend = await verifyEnteredOtp(testEmail, '000000');
    expect(firstFailedAfterResend.message).toContain('4 attempt(s) remaining');
  });

  it('does not delete a newer verified marker if verification generation changed mid-flight', async () => {
    await markEmailVerified(testEmail);
    const baseEval = evalSpy.getMockImplementation()!;
    let releaseClear!: () => void;
    const pauseClear = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    let paused = true;

    evalSpy.mockImplementation(async (...args: any[]) => {
      if (paused && String(args[0]).includes('currentGen')) {
        paused = false;
        await pauseClear;
      }
      return baseEval(...(args as [any]));
    });

    const staleMissingReq = verifyEnteredOtp(testEmail, '999999');
    // Another request finishes verification and bumps verified_gen before stale request deletes verifiedKey
    await markEmailVerified(testEmail);
    releaseClear();

    const staleRes = await staleMissingReq;
    expect(staleRes.success).toBe(false);
    expect(await isEmailVerified(testEmail)).toBe(true);
  });

  it('distinguishes false dispatch-marker reconciliation from Redis errors in hasDispatchedOtp via BullMQ Redis job', async () => {
    const hashA = await storeHashedOtp(testEmail, '111111');
    const getJobSpy = vi.spyOn(emailQueue, 'getJob').mockResolvedValue({ id: `otp-${hashA.slice(0, 24)}` } as any);

    // Transient Redis write failure preserves code A reuse when BullMQ Redis holds the job
    evalSpy.mockRejectedValueOnce(new Error('Redis timeout'));
    expect(await hasDispatchedOtp(testEmail)).toBe(true);

    // Restored Redis lets code A reconcile dispatchedKey cleanly
    expect(await hasDispatchedOtp(testEmail)).toBe(true);
    expect(getJobSpy).toHaveBeenCalled();

    // If a concurrent resend replaces otpKey before reconciliation writes, false triggers re-read
    const hashA2 = await storeHashedOtp(testEmail, '222222');
    const hashB = hashOtp(testEmail, '333333');
    vi.spyOn(redisClient, 'get').mockImplementationOnce(async (key: any) =>
      String(key).startsWith(redisKey('otp:')) ? hashA2 : null
    );
    // Simulate Redis holding undispatched hashB when MARK_OTP_DISPATCHED_LUA runs
    redisStore.set(redisKey(`otp:${testEmail}`), hashB);
    expect(await hasDispatchedOtp(testEmail)).toBe(false);

    // Once hashB itself is marked dispatched, re-read detects it as active & dispatched
    vi.spyOn(redisClient, 'get').mockImplementationOnce(async (key: any) =>
      String(key).startsWith(redisKey('otp:')) ? hashA2 : null
    );
    await markOtpDispatched(testEmail, hashB);
    expect(await hasDispatchedOtp(testEmail)).toBe(true);
  });

  it('ignores failed BullMQ OTP jobs and clears dispatch marker when the active OTP job fails', async () => {
    const hashA = await storeHashedOtp(testEmail, '111111');
    await markOtpDispatched(testEmail, hashA);

    vi.spyOn(emailQueue, 'getJob').mockResolvedValueOnce({
      id: otpJobIdFromHash(hashA),
      isFailed: async () => true,
    } as any);
    expect(await hasDispatchedOtp(testEmail)).toBe(false);

    // Mismatched failed job ID does not erase a newer OTP's dispatch marker
    await clearOtpDispatchForJob(testEmail, 'otp-different-job');
    expect(await hasDispatchedOtp(testEmail)).toBe(true);

    // Matching failed job ID clears the stale dispatch marker cleanly
    await clearOtpDispatchForJob(testEmail, otpJobIdFromHash(hashA));
    vi.spyOn(emailQueue, 'getJob').mockResolvedValueOnce(null);
    expect(await hasDispatchedOtp(testEmail)).toBe(false);
  });

  it('assigns unique grant IDs per verification and skips consumption if grant is missing or newer', async () => {
    await storeHashedOtp(testEmail, '123456');
    expect((await verifyEnteredOtp(testEmail, '123456')).success).toBe(true);
    const grant1 = await getVerificationGeneration(testEmail);
    expect(grant1).toBeTruthy();

    await storeHashedOtp(testEmail, '654321');
    expect((await verifyEnteredOtp(testEmail, '654321')).success).toBe(true);
    const grant2 = await getVerificationGeneration(testEmail);
    expect(grant2).toBeTruthy();
    expect(grant2).not.toBe(grant1);

    // Stale grant1 cannot consume grant2's verification
    expect(await consumeVerifiedEmail(testEmail, grant1)).toBe(false);
    expect(await isEmailVerified(testEmail)).toBe(true);

    // Matching grant2 consumes cleanly
    expect(await consumeVerifiedEmail(testEmail, grant2)).toBe(true);
    expect(await isEmailVerified(testEmail)).toBe(false);
  });

  it.skipIf(!process.env.TEST_REDIS_URL)(
    'executes production CONSUME_OTP_LUA atomically against an isolated TEST_REDIS_URL fixture',
    async () => {
      vi.restoreAllMocks();
      const isolatedRedis = new Redis(process.env.TEST_REDIS_URL!, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      });
      const uniqueEmail = `redis-lua-${Date.now()}@example.com`;
      const otpKey = redisKey(`otp:${uniqueEmail}`);
      const attemptsKey = redisKey(`otp_attempts:${uniqueEmail}`);
      const verifiedKey = redisKey(`verified_email:${uniqueEmail}`);
      const dispatchedKey = redisKey(`otp_dispatched:${uniqueEmail}`);
      const recentlyVerifiedKey = redisKey(`otp_recent:${uniqueEmail}`);
      const verifiedGenKey = redisKey(`verified_gen:${uniqueEmail}`);
      const hashed = hashOtp(uniqueEmail, '654321');
      const grantId = 'grant-lua-test';

      try {
        await isolatedRedis.set(otpKey, hashed, 'EX', 60);
        await isolatedRedis.set(attemptsKey, '0', 'EX', 60);

        let releaseBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => {
          releaseBarrier = resolve;
        });
        const contenders = Array.from({ length: 5 }, async () => {
          await barrier;
          return isolatedRedis.eval(
            CONSUME_OTP_LUA,
            6,
            otpKey,
            attemptsKey,
            verifiedKey,
            dispatchedKey,
            recentlyVerifiedKey,
            verifiedGenKey,
            hashed,
            '60',
            '10',
            '120',
            grantId
          );
        });
        releaseBarrier();
        const results = (await Promise.all(contenders)).map(Number);

        expect(results.filter((v) => v === 1)).toHaveLength(1);
        expect(results.filter((v) => v === 0)).toHaveLength(4);
        expect(await isolatedRedis.get(verifiedKey)).toBe('true');
        expect(await isolatedRedis.get(verifiedGenKey)).toBe(grantId);
      } finally {
        await isolatedRedis.del(
          otpKey,
          attemptsKey,
          verifiedKey,
          dispatchedKey,
          recentlyVerifiedKey,
          verifiedGenKey
        );
        await isolatedRedis.quit();
      }
    }
  );
});
