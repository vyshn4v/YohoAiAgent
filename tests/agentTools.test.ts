import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  clearPendingBookingClaims,
  sendVerificationOtpTool,
  verifyOtpTool,
  scheduleEnquiryTool,
} from '../src/tools/index.js';
import * as otpService from '../src/services/otpService.js';
import * as emailQueue from '../src/queues/emailQueue.js';
import * as enquiryQueue from '../src/queues/enquiryQueue.js';
import * as enquiryService from '../src/services/enquiryService.js';
import { getPgPool, closePgPool } from '../src/services/pgVectorService.js';
import { processEnquiryJob } from '../src/workers/enquiryWorker.js';
import { processEmailJob } from '../src/workers/emailWorker.js';
import { loadEnvironmentConfig, resolveOtpSecret } from '../src/config/index.js';
import { REDIS_KEY_PREFIX, redisClient, redisKey } from '../src/services/redisClient.js';

function createToolRedisMock() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();

  const getSpy = vi.spyOn(redisClient, 'get').mockImplementation(async (k: any) => store.get(String(k)) ?? null);
  const setSpy = vi
    .spyOn(redisClient, 'set')
    .mockImplementation(async (k: any, v: any, ...args: any[]) => {
      const key = String(k);
      const exIdx = args.indexOf('EX');
      let parsedTtl: number | undefined;
      if (exIdx !== -1) {
        parsedTtl = Number(args[exIdx + 1]);
        if (!Number.isInteger(parsedTtl) || parsedTtl <= 0) {
          throw new Error(`ERR invalid expire time in set: ${args[exIdx + 1]}`);
        }
      }
      store.set(key, String(v));
      if (parsedTtl !== undefined) ttls.set(key, parsedTtl);
      return 'OK' as any;
    });
  const delSpy = vi.spyOn(redisClient, 'del').mockImplementation(async (...keys: any[]) => {
    let deleted = 0;
    for (const k of keys) {
      if (store.delete(String(k))) deleted++;
    }
    return deleted as any;
  });
  const evalSpy = vi.spyOn(redisClient, 'eval').mockImplementation(async (script: any, numKeys: any, ...rest: any[]) => {
    const s = String(script);
    const keyCount = Number(numKeys);
    const keys = rest.slice(0, keyCount).map(String);
    const args = rest.slice(keyCount).map(String);

    if (s.includes("'CLAIMED'")) {
      const [verifiedKey, verifiedGenKey, metaKey, jsonKey, retryKey] = keys;
      const [expectedGrant, metaVal, claimJson, ttlSec] = args;
      if (store.has(metaKey)) {
        return ['EXISTING', store.get(jsonKey) || ''] as any;
      }
      if (store.get(verifiedKey) !== 'true') {
        return ['UNVERIFIED', ''] as any;
      }
      const liveGrant = store.get(verifiedGenKey) || '';
      if (!liveGrant || liveGrant !== expectedGrant) {
        return ['GRANT_MISMATCH', ''] as any;
      }
      const ttlNum = Number(ttlSec);
      if (!Number.isInteger(ttlNum) || ttlNum <= 0) {
        throw new Error(`ERR invalid expire time in claim: ${ttlSec}`);
      }
      store.set(metaKey, metaVal);
      store.set(jsonKey, claimJson);
      store.set(retryKey, expectedGrant);
      ttls.set(metaKey, ttlNum);
      ttls.set(jsonKey, ttlNum);
      ttls.set(retryKey, ttlNum);
      return ['CLAIMED', claimJson] as any;
    }

    if (s.includes("ARGV[4] == '1'")) {
      const [metaKey, jsonKey, retryKey] = keys;
      const [metaVal, claimJson, ttlSec, completedFlag] = args;
      const ttlNum = Number(ttlSec);
      if (!Number.isInteger(ttlNum) || ttlNum <= 0) {
        throw new Error(`ERR invalid expire time in save claim: ${ttlSec}`);
      }
      store.set(metaKey, metaVal);
      store.set(jsonKey, claimJson);
      ttls.set(metaKey, ttlNum);
      ttls.set(jsonKey, ttlNum);
      if (completedFlag === '1') {
        store.delete(retryKey);
      }
      return 1 as any;
    }

    if (s.includes('currentGrant')) {
      const [verifiedKey, recentlyVerifiedKey, verifiedGenKey] = keys;
      const [expectedGrant] = args;
      const currentGrant = store.get(verifiedGenKey) || '';
      if (!currentGrant || currentGrant !== expectedGrant) {
        return 0 as any;
      }
      store.delete(verifiedKey);
      store.delete(recentlyVerifiedKey);
      return 1 as any;
    }

    if (s.includes('pexpire') && s.includes("'incr'")) {
      const [rateKey] = keys;
      const [windowMs] = args;
      const next = Number(store.get(rateKey) || '0') + 1;
      store.set(rateKey, String(next));
      ttls.set(rateKey, Math.ceil(Number(windowMs) / 1000));
      return next as any;
    }

    return 1 as any;
  });

  return { store, ttls, getSpy, setSpy, delSpy, evalSpy };
}

function seedVerifiedGrant(
  mock: ReturnType<typeof createToolRedisMock>,
  email: string,
  grantId = `grant-${email}`
): string {
  const normalized = email.toLowerCase().trim();
  mock.store.set(redisKey(`verified_email:${normalized}`), 'true');
  mock.store.set(redisKey(`verified_gen:${normalized}`), grantId);
  return grantId;
}

describe('Agent Tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPendingBookingClaims();
    enquiryService.resetEnquiryTableState();
  });

  describe('sendVerificationOtpTool', () => {
    it('should generate OTP, store in Redis, enqueue BullMQ email job, and mark dispatched', async () => {
      createToolRedisMock();
      const storeSpy = vi.spyOn(otpService, 'storeHashedOtp').mockResolvedValue('hash123');
      const queueSpy = vi.spyOn(emailQueue, 'enqueueOtpEmail').mockResolvedValue('job-1' as any);
      const dispatchSpy = vi.spyOn(otpService, 'markOtpDispatched').mockResolvedValue(true);

      const res = await sendVerificationOtpTool.invoke({
        email: 'test@domain.com',
        name: 'Alex',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('sent');
      expect(parsed.message).toContain('6-digit verification code has been dispatched');
      expect(storeSpy).toHaveBeenCalledWith('test@domain.com', expect.any(String));
      expect(queueSpy).toHaveBeenCalledWith('test@domain.com', expect.any(String), 'Alex', 'hash123');
      expect(dispatchSpy).toHaveBeenCalledWith('test@domain.com', 'hash123');
    });

    it('preserves queue acceptance and OTP uiAction when markOtpDispatched fails after enqueue', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const mock = createToolRedisMock();
      const email = 'marker-fail@domain.com';
      vi.spyOn(otpService, 'storeHashedOtp').mockImplementation(async (_e, otp) => {
        const h = `hash:${otp}`;
        mock.store.set(redisKey(`otp:${email}`), h);
        return h;
      });
      const enqueueSpy = vi.spyOn(emailQueue, 'enqueueOtpEmail').mockResolvedValue('job-ok' as any);
      vi.spyOn(emailQueue.emailQueue, 'getJob').mockResolvedValueOnce({ id: 'otp-ok' } as any);
      const dispatchSpy = vi
        .spyOn(otpService, 'markOtpDispatched')
        .mockRejectedValueOnce(new Error('Marker write failed 1'))
        .mockRejectedValueOnce(new Error('Marker write failed 2'))
        .mockResolvedValueOnce(true);

      const res = JSON.parse(
        await sendVerificationOtpTool.invoke({
          email,
          name: 'Alex',
        })
      );

      expect(res.status).toBe('sent');
      expect(res.uiAction?.type).toBe('otp_input');
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(dispatchSpy).toHaveBeenCalledTimes(2);
      expect(await otpService.hasDispatchedOtp(email)).toBe(true);
    });

    it('enforces Redis-backed per-email OTP rate limiting across rapid requests', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      createToolRedisMock();
      vi.spyOn(otpService, 'storeHashedOtp').mockResolvedValue('hash-rate');
      vi.spyOn(emailQueue, 'enqueueOtpEmail').mockResolvedValue('job-rate' as any);
      vi.spyOn(otpService, 'markOtpDispatched').mockResolvedValue(true);

      for (let i = 0; i < 5; i++) {
        const ok = JSON.parse(
          await sendVerificationOtpTool.invoke({ email: 'flood@domain.com', name: 'Alex' })
        );
        expect(ok.status).toBe('sent');
      }

      const throttled = JSON.parse(
        await sendVerificationOtpTool.invoke({ email: 'flood@domain.com', name: 'Alex' })
      );
      expect(throttled.status).toBe('error');
      expect(throttled.message).toContain('Too many verification code requests');
    });

    it('rolls back the stored OTP challenge if enqueueOtpEmail fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      createToolRedisMock();
      vi.spyOn(otpService, 'storeHashedOtp').mockResolvedValue('hash-fail');
      const rollbackSpy = vi.spyOn(otpService, 'rollbackOtpChallenge').mockResolvedValue();
      const dispatchSpy = vi.spyOn(otpService, 'markOtpDispatched').mockResolvedValue(true);
      vi.spyOn(emailQueue, 'enqueueOtpEmail').mockRejectedValue(new Error('BullMQ down'));

      const res = await sendVerificationOtpTool.invoke({
        email: 'fail@domain.com',
        name: 'Alex',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('error');
      expect(parsed.message).toContain('BullMQ down');
      expect(rollbackSpy).toHaveBeenCalledWith('fail@domain.com', 'hash-fail');
      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('reconciles against active challenge when markOtpDispatched returns false without prompting stale code', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      createToolRedisMock();
      vi.spyOn(otpService, 'storeHashedOtp').mockResolvedValue('stale-hash');
      vi.spyOn(emailQueue, 'enqueueOtpEmail').mockResolvedValue('job-stale' as any);
      const dispatchSpy = vi.spyOn(otpService, 'markOtpDispatched').mockResolvedValue(false);

      // Case 1: Superseded before newer OTP was dispatched -> error, no otp_input
      vi.spyOn(otpService, 'hasDispatchedOtp').mockResolvedValueOnce(false);
      const notDispatchedRes = JSON.parse(
        await sendVerificationOtpTool.invoke({ email: 'race1@domain.com', name: 'Alex' })
      );
      expect(notDispatchedRes.status).toBe('error');
      expect(notDispatchedRes.uiAction).toBeNull();
      expect(dispatchSpy).toHaveBeenCalledTimes(1);

      // Case 2: Superseded by an already-dispatched newer OTP -> prompt for latest code only
      vi.spyOn(otpService, 'hasDispatchedOtp').mockResolvedValueOnce(true);
      const newerDispatchedRes = JSON.parse(
        await sendVerificationOtpTool.invoke({ email: 'race2@domain.com', name: 'Alex' })
      );
      expect(newerDispatchedRes.status).toBe('sent');
      expect(newerDispatchedRes.superseded).toBe(true);
      expect(newerDispatchedRes.uiAction?.type).toBe('otp_input');
      expect(newerDispatchedRes.message).toContain('newer');
    });
  });

  describe('verifyOtpTool', () => {
    it('should return verified status when code matches', async () => {
      vi.spyOn(otpService, 'verifyEnteredOtp').mockResolvedValue({
        success: true,
        message: 'Email successfully verified!',
      });

      const res = await verifyOtpTool.invoke({
        email: 'test@domain.com',
        otp: '123456',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('verified');
      expect(parsed.message).toContain('successfully verified');
    });

    it('should return failed status when code does not match', async () => {
      vi.spyOn(otpService, 'verifyEnteredOtp').mockResolvedValue({
        success: false,
        message: 'Invalid code.',
      });

      const res = await verifyOtpTool.invoke({
        email: 'test@domain.com',
        otp: '000000',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('failed');
      expect(parsed.message).toBe('Invalid code.');
    });
  });

  describe('scheduleEnquiryTool', () => {
    it('should reject scheduling if email is unverified', async () => {
      createToolRedisMock();
      vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(false);

      const res = await scheduleEnquiryTool.invoke({
        name: 'Sarah Connor',
        email: 'sarah@skynet.com',
        phone: '+1 555-0199',
        reason: 'Discuss AI agent architecture',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('unverified');
      expect(parsed.message).toContain('has not been verified yet');
    });

    it('should reject scheduling when phone or reason is missing', async () => {
      const verifiedSpy = vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(true);

      const res = await scheduleEnquiryTool.invoke({
        name: 'John Doe',
        email: 'john@example.com',
        phone: ' ',
        reason: 'Discuss AI project',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('missing_fields');
      expect(verifiedSpy).not.toHaveBeenCalled();
    });

    it('rejects oversized contact fields cleanly without enqueueing', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const enqueueSpy = vi.spyOn(enquiryQueue, 'enqueueEnquiry');

      const res = await scheduleEnquiryTool.invoke({
        name: 'A'.repeat(256),
        email: 'john@example.com',
        phone: '+1 555-0100',
        reason: 'Valid reason',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('invalid_fields');
      expect(parsed.message).toContain('255');
      expect(enqueueSpy).not.toHaveBeenCalled();
    });

    it('should enqueue enquiry to BullMQ (not direct Redis), promise 24-hour response, and consume verified email once', async () => {
      const mock = createToolRedisMock();
      const grantId = seedVerifiedGrant(mock, 'john@example.com', 'grant-john');
      const consumeSpy = vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue(true);
      const enqueueSpy = vi.spyOn(enquiryQueue, 'enqueueEnquiry').mockResolvedValue('enquiry-1' as any);

      const res = await scheduleEnquiryTool.invoke({
        name: 'John Doe',
        email: 'john@example.com',
        phone: '+1 555-0100',
        reason: 'Consulting on LangGraph and BullMQ integration',
      });

      const parsed = JSON.parse(res);
      expect(parsed.status).toBe('confirmed');
      expect(parsed.enquiryId).toBeDefined();
      expect(parsed.message).toContain('within 24 hours');
      // Confirmed enquiries must go through enquiryQueue to Postgres, never stored in Redis
      expect(Array.from(mock.store.keys()).some((k) => k.startsWith('enquiry:'))).toBe(false);
      expect(mock.store.has('enquiries:list')).toBe(false);
      expect(consumeSpy).toHaveBeenCalledWith('john@example.com', grantId);
      const claimTtl = mock.ttls.get(redisKey(`booking_claim:john@example.com:${grantId}`));
      expect(Number.isInteger(claimTtl)).toBe(true);
      expect(claimTtl).toBeGreaterThan(0);
      expect(claimTtl).toBeLessThanOrEqual(86400 * 30);
      await expect(redisClient.set('bad:ttl', '1', 'EX', 0)).rejects.toThrow('invalid expire time');
      expect(enqueueSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          enquiryId: parsed.enquiryId,
          name: 'John Doe',
          email: 'john@example.com',
          createdAt: expect.any(String),
        })
      );
    });

    it('reconciles consumeVerifiedEmail loss (even when verifiedKey was already deleted) using recorded completion', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      seedVerifiedGrant(mock, 'resume@example.com', 'grant-resume');
      const enqueueSpy = vi
        .spyOn(enquiryQueue, 'enqueueEnquiry')
        .mockResolvedValue('enquiry-resume' as any);

      // Redis actually applies DEL on Attempt 1, but caller receives a network error
      vi.spyOn(otpService, 'isEmailVerified')
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
      const consumeSpy = vi
        .spyOn(otpService, 'consumeVerifiedEmail')
        .mockRejectedValueOnce(new Error('Connection reset after DEL'))
        .mockResolvedValueOnce(true);

      const args = {
        name: '  Resume|Name  ',
        email: 'resume@example.com',
        phone: '+1 555-0200',
        reason: 'Discuss AI rollout',
      };

      const firstRes = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(firstRes.status).toBe('error');
      expect(firstRes.enquiryId).toBeTruthy();

      // Different field boundary cannot hijack the saved completion even with `|` inside original name
      const boundaryMismatchRes = JSON.parse(
        await scheduleEnquiryTool.invoke({
          name: 'Resume',
          email: 'resume@example.com',
          phone: 'Name|+1 555-0200',
          reason: 'Discuss AI rollout',
        })
      );
      expect(boundaryMismatchRes.status).toBe('unverified');

      // Whitespace-only difference still matches tuple fingerprint and resumes original booking
      const retryRes = JSON.parse(
        await scheduleEnquiryTool.invoke({
          ...args,
          name: 'Resume|Name',
        })
      );
      expect(retryRes.status).toBe('confirmed');
      expect(retryRes.enquiryId).toBe(firstRes.enquiryId);

      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(consumeSpy).toHaveBeenCalledTimes(2);
    });

    it('reuses claimed enquiryId and retries enqueueEnquiry after transient queue failure', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      seedVerifiedGrant(mock, 'otherfail@example.com', 'grant-notify-retry');
      const consumeSpy = vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue(true);
      const enqueueSpy = vi
        .spyOn(enquiryQueue, 'enqueueEnquiry')
        .mockRejectedValueOnce(new Error('Queue offline'))
        .mockResolvedValueOnce('job-ok' as any);

      const args = {
        name: 'Retry Notify User',
        email: 'otherfail@example.com',
        phone: '+1 555-0300',
        reason: 'Backend check',
      };

      const failRes = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(failRes.status).toBe('error');
      expect(failRes.enquiryId).toBeTruthy();
      expect(consumeSpy).not.toHaveBeenCalled();

      const okRes = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(okRes.status).toBe('confirmed');
      expect(okRes.enquiryId).toBe(failRes.enquiryId);

      expect(enqueueSpy).toHaveBeenCalledTimes(2);
      expect(enqueueSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ enquiryId: failRes.enquiryId })
      );
      expect(consumeSpy).toHaveBeenCalledTimes(1);
    });

    it('retries with the same deterministic enquiryId if saving Redis claim checkpoint fails after enqueueEnquiry', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      const email = 'checkpoint-fail@example.com';
      seedVerifiedGrant(mock, email, 'grant-ckpt');
      const enqueueSpy = vi.spyOn(enquiryQueue, 'enqueueEnquiry').mockResolvedValue('job-ckpt' as any);

      // Enqueue succeeds on Attempt 1, then atomic SAVE_BOOKING_CLAIM_LUA throws on checkpoint
      const baseEval = mock.evalSpy.getMockImplementation()!;
      let failCheckpointOnce = true;
      mock.evalSpy.mockImplementation(async (...evalArgs: any[]) => {
        if (failCheckpointOnce && String(evalArgs[0]).includes("ARGV[4] == '1'")) {
          failCheckpointOnce = false;
          throw new Error('Redis blip during checkpoint');
        }
        return baseEval(...(evalArgs as [any, any, ...any[]]));
      });

      const args = {
        name: 'Checkpoint User',
        email,
        phone: '+1 555-0400',
        reason: 'Check idempotent enqueue retry',
      };

      const first = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(first.status).toBe('error');

      const second = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(second.status).toBe('confirmed');
      expect(enqueueSpy).toHaveBeenCalledTimes(2);
      expect(enqueueSpy.mock.calls[0][0].enquiryId).toBe(second.enquiryId);
      expect(enqueueSpy.mock.calls[1][0].enquiryId).toBe(second.enquiryId);
    });

    it('blocks competing bookings from claiming the same active verification grant', async () => {
      const mock = createToolRedisMock();
      seedVerifiedGrant(mock, 'shared@example.com', 'grant-shared');
      vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue(true);

      let notifyFirstInEnqueue!: () => void;
      const firstReachedEnqueue = new Promise<void>((resolve) => {
        notifyFirstInEnqueue = resolve;
      });
      let releaseFirstEnqueue!: () => void;
      const letFirstEnqueueFinish = new Promise<void>((resolve) => {
        releaseFirstEnqueue = resolve;
      });

      const enqueueSpy = vi
        .spyOn(enquiryQueue, 'enqueueEnquiry')
        .mockImplementationOnce(async () => {
          notifyFirstInEnqueue();
          await letFirstEnqueueFinish;
          return 'job-a' as any;
        })
        .mockResolvedValue('job-b' as any);

      // Booking A claims the verification grant and pauses mid-flight
      const bookingA = scheduleEnquiryTool.invoke({
        name: 'Alice',
        email: 'shared@example.com',
        phone: '+1 555-1111',
        reason: 'Project Alpha',
      });

      await firstReachedEnqueue;

      // Competing Booking B racing on the same email (different details) while grant is held
      const bookingB = scheduleEnquiryTool.invoke({
        name: 'Alice',
        email: 'shared@example.com',
        phone: '+1 555-2222',
        reason: 'Project Beta',
      });

      releaseFirstEnqueue();
      const [resA, resB] = [JSON.parse(await bookingA), JSON.parse(await bookingB)];
      expect(resA.status).toBe('confirmed');
      expect(resB.status).toBe('error');
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
    });

    it('allows a fresh grant with different details without clobbering an incomplete claim from an earlier grant', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      const email = 'multi-grant@example.com';

      // Grant 1 fails enqueueEnquiry transiently
      seedVerifiedGrant(mock, email, 'grant-1');
      const enqueueSpy = vi
        .spyOn(enquiryQueue, 'enqueueEnquiry')
        .mockRejectedValueOnce(new Error('Transient Redis queue error'))
        .mockResolvedValue('job-ok' as any);

      const booking1Args = {
        name: 'Alice',
        email,
        phone: '+1 555-0001',
        reason: 'First project',
      };
      const firstAttempt = JSON.parse(await scheduleEnquiryTool.invoke(booking1Args));
      expect(firstAttempt.status).toBe('error');
      expect(firstAttempt.enquiryId).toBeTruthy();

      // Fresh OTP Grant 2 arrives for different details -> must succeed without blocking or deleting Grant 1
      seedVerifiedGrant(mock, email, 'grant-2');
      const booking2Args = {
        name: 'Alice',
        email,
        phone: '+1 555-0002',
        reason: 'Second project',
      };
      const secondGrantRes = JSON.parse(await scheduleEnquiryTool.invoke(booking2Args));
      expect(secondGrantRes.status).toBe('confirmed');
      expect(secondGrantRes.enquiryId).not.toBe(firstAttempt.enquiryId);

      // Fresh Grant 3 is verified, then Grant 1 retries: Grant 1 resumes AND does not consume Grant 3
      seedVerifiedGrant(mock, email, 'grant-3');
      const retryBooking1 = JSON.parse(await scheduleEnquiryTool.invoke(booking1Args));
      expect(retryBooking1.status).toBe('confirmed');
      expect(retryBooking1.enquiryId).toBe(firstAttempt.enquiryId);
      expect(mock.store.get(redisKey(`verified_email:${email}`))).toBe('true');
      expect(mock.store.get(redisKey(`verified_gen:${email}`))).toBe('grant-3');
      expect(enqueueSpy).toHaveBeenCalledTimes(3);
    });

    it('rejects expired or unverified CLAIM_BOOKING_LUA attempts', async () => {
      createToolRedisMock();
      const email = 'claim-guard@example.com';
      const expiredClaimRes = (await redisClient.eval(
        "local claimMeta = redis.call('get', KEYS[3]) if claimMeta then return {'EXISTING'} end if redis.call('get', KEYS[1]) ~= 'true' then return {'UNVERIFIED', ''} end return {'CLAIMED'}",
        5,
        redisKey(`verified_email:${email}`),
        redisKey(`verified_gen:${email}`),
        redisKey(`booking_claim_meta:${email}:grant-other`),
        redisKey(`booking_claim:${email}:grant-other`),
        redisKey(`booking_retry:${email}:fp-other`),
        'grant-other',
        'meta',
        'json',
        '60'
      )) as [string, string];
      expect(expiredClaimRes[0]).toBe('UNVERIFIED');
    });
  });

  describe('enquiryQueue, enquiryService (Postgres), and enquiryWorker', () => {
    it('enqueues enquiries with BullMQ-safe deterministic jobId for deduplication', async () => {
      const addSpy = vi
        .spyOn(enquiryQueue.enquiryQueue, 'add')
        .mockResolvedValueOnce({ id: 'enquiry-e-1' } as any);

      const jobId = await enquiryQueue.enqueueEnquiry({
        enquiryId: 'e-1',
        name: 'Alice',
        email: 'alice@example.com',
        phone: '+1 555-0100',
        reason: 'Consulting',
        createdAt: '2026-11-29T10:00:00.000Z',
      });

      expect(jobId).toBe('enquiry-e-1');
      expect(addSpy).toHaveBeenCalledWith(
        'persist_enquiry',
        expect.objectContaining({ enquiryId: 'e-1', email: 'alice@example.com' }),
        { jobId: 'enquiry-e-1' }
      );
    });

    it('initializes table, persists idempotently, and paginates from PostgreSQL', async () => {
      const pool = getPgPool();
      const createdDate = new Date('2026-11-29T12:00:00.000Z');
      const querySpy = vi
        .spyOn(pool, 'query')
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [{ total: 3 }] } as any)
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'uuid-1',
              name: 'Bob',
              email: 'bob@example.com',
              phone: '+1 555-0200',
              reason: 'Architecture',
              status: 'confirmed',
              createdAt: createdDate,
            },
          ],
        } as any);

      expect(await enquiryService.initEnquiryTable()).toBe(true);
      await enquiryService.saveEnquiry({
        id: 'uuid-1',
        name: 'Bob',
        email: 'bob@example.com',
        phone: '+1 555-0200',
        reason: 'Architecture',
        status: 'confirmed',
        createdAt: '2026-11-29T12:00:00.000Z',
      });
      const listed = await enquiryService.listEnquiries(2, 10);

      expect(querySpy).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS enquiries'));
      expect(querySpy).toHaveBeenCalledWith(
        expect.stringContaining('ON CONFLICT (id) DO NOTHING'),
        expect.arrayContaining(['uuid-1', 'bob@example.com', 'confirmed'])
      );
      expect(listed.total).toBe(3);
      expect(listed.enquiries[0].createdAt).toBe('2026-11-29T12:00:00.000Z');
      await closePgPool();
    });

    it('enquiryWorker persists to PostgreSQL and then enqueues host notification and user confirmation emails', async () => {
      const saveSpy = vi.spyOn(enquiryService, 'saveEnquiry').mockResolvedValueOnce();
      const notifySpy = vi.spyOn(emailQueue, 'enqueueLeadNotification').mockResolvedValueOnce('lead-job-1' as any);
      const confirmSpy = vi.spyOn(emailQueue, 'enqueueUserConfirmation').mockResolvedValueOnce('confirm-job-1' as any);

      await processEnquiryJob({
        enquiryId: 'enq-worker-1',
        name: 'Charlie',
        email: 'charlie@example.com',
        phone: '+1 555-0300',
        reason: 'Team Workshop',
        createdAt: '2026-11-29T13:00:00.000Z',
      });

      expect(saveSpy).toHaveBeenCalledWith({
        id: 'enq-worker-1',
        name: 'Charlie',
        email: 'charlie@example.com',
        phone: '+1 555-0300',
        reason: 'Team Workshop',
        status: 'confirmed',
        createdAt: '2026-11-29T13:00:00.000Z',
      });
      expect(notifySpy).toHaveBeenCalledWith({
        enquiryId: 'enq-worker-1',
        name: 'Charlie',
        email: 'charlie@example.com',
        phone: '+1 555-0300',
        reason: 'Team Workshop',
      });
      expect(confirmSpy).toHaveBeenCalledWith({
        enquiryId: 'enq-worker-1',
        name: 'Charlie',
        email: 'charlie@example.com',
        phone: '+1 555-0300',
        reason: 'Team Workshop',
      });
    });

    it('self-heals enquiries table initialization on listEnquiries after cold-boot startup miss', async () => {
      const pool = getPgPool();
      const querySpy = vi
        .spyOn(pool, 'query')
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [] } as any)
        .mockResolvedValueOnce({ rows: [{ total: 0 }] } as any)
        .mockResolvedValueOnce({ rows: [] } as any);

      const res = await enquiryService.listEnquiries(1, 20);
      expect(res).toEqual({ total: 0, enquiries: [] });
      expect(querySpy).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS enquiries'));
      await closePgPool();
    });
  });

  describe('emailQueue durable deduplication and BullMQ-safe jobId', () => {
    it('uses dash-separated jobId, deduplicates across retries after completion, and allows retry if add rejects', async () => {
      const mock = createToolRedisMock();
      const addSpy = vi
        .spyOn(emailQueue.emailQueue, 'add')
        .mockRejectedValueOnce(new Error('BullMQ temporary error'))
        .mockResolvedValueOnce({ id: 'lead-enq-123' } as any);

      const lead = {
        enquiryId: 'enq-123',
        name: 'Alice',
        email: 'alice@example.com',
        phone: '+1 555-0100',
        reason: 'Consulting',
      };

      // First attempt rejects -> no durable receipt stored, so retry proceeds
      await expect(emailQueue.enqueueLeadNotification(lead)).rejects.toThrow('BullMQ temporary error');
      expect(mock.store.has(redisKey('lead_notified-enq-123'))).toBe(false);
      expect(REDIS_KEY_PREFIX).toBe('PORTFOLIO_AGENT');
      expect(emailQueue.emailQueue.opts.prefix).toBe('PORTFOLIO_AGENT');
      expect(enquiryQueue.enquiryQueue.opts.prefix).toBe('PORTFOLIO_AGENT');

      // Second attempt succeeds with BullMQ-safe jobId (no `:`) and records durable receipt
      const firstId = await emailQueue.enqueueLeadNotification(lead);
      expect(firstId).toBe('lead-enq-123');
      expect(addSpy).toHaveBeenLastCalledWith(
        'lead_notification',
        expect.objectContaining({ type: 'lead_notification', email: 'alice@example.com' }),
        expect.objectContaining({
          jobId: 'lead-enq-123',
          removeOnComplete: expect.objectContaining({ age: 3600 }),
        })
      );

      // Third attempt hits durable receipt and does not duplicate BullMQ add
      const dedupedId = await emailQueue.enqueueLeadNotification(lead);
      expect(dedupedId).toBe('lead-enq-123');
      expect(addSpy).toHaveBeenCalledTimes(2);

      // Fallback without enquiryId also avoids ':' so BullMQ never rejects custom jobId
      addSpy.mockResolvedValueOnce({ id: 'lead-fallback' } as any);
      await emailQueue.enqueueLeadNotification({
        name: 'Bob',
        email: 'bob@example.com',
        phone: '+1 555-0200',
        reason: 'Follow-up',
      });
      const lastJobOpts = addSpy.mock.calls[addSpy.mock.calls.length - 1]?.[2] as any;
      expect(lastJobOpts.jobId).not.toContain(':');
    });

    it('enqueues and delivers visitor confirmation email with durable deduplication', async () => {
      const mock = createToolRedisMock();
      const addSpy = vi
        .spyOn(emailQueue.emailQueue, 'add')
        .mockResolvedValueOnce({ id: 'confirm-enq-456' } as any);

      const lead = {
        enquiryId: 'enq-456',
        name: 'Dana',
        email: 'dana@example.com',
        phone: '+1 555-0400',
        reason: 'Architecture Review',
      };

      const jobId = await emailQueue.enqueueUserConfirmation(lead);
      expect(jobId).toBe('confirm-enq-456');
      expect(mock.store.has(redisKey('user_confirmed-enq-456'))).toBe(true);
      expect(addSpy).toHaveBeenCalledWith(
        'user_confirmation',
        expect.objectContaining({ type: 'user_confirmation', email: 'dana@example.com' }),
        expect.objectContaining({ jobId: 'confirm-enq-456' })
      );

      // Duplicate retry uses durable receipt without re-adding to BullMQ
      expect(await emailQueue.enqueueUserConfirmation(lead)).toBe('confirm-enq-456');
      expect(addSpy).toHaveBeenCalledTimes(1);

      // Email worker sends confirmation directly to the visitor email address
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const sendMailSpy = vi.fn().mockResolvedValueOnce({ messageId: 'msg-confirm-1' });
      const res = await processEmailJob(
        {
          type: 'user_confirmation',
          name: 'Dana',
          email: 'dana@example.com',
          phone: '+1 555-0400',
          reason: 'Architecture Review',
        },
        { sendMail: sendMailSpy } as any,
        'confirm-enq-456'
      );

      expect(res).toEqual({ messageId: 'msg-confirm-1', email: 'dana@example.com' });
      expect(sendMailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'dana@example.com',
          subject: expect.stringContaining('Confirmed'),
        })
      );
    });

    it('encrypts OTP in BullMQ job payload instead of storing plaintext OTP in Redis', async () => {
      const addSpy = vi
        .spyOn(emailQueue.emailQueue, 'add')
        .mockResolvedValueOnce({ id: 'otp-enc-1' } as any);

      await emailQueue.enqueueOtpEmail('enc@example.com', '654321', 'Alice', 'hash-abc');

      const jobData = addSpy.mock.calls[0]?.[1] as any;
      expect(jobData.otp).toBeUndefined();
      expect(typeof jobData.encryptedOtp).toBe('string');
      expect(jobData.encryptedOtp).not.toContain('654321');
      expect(emailQueue.decryptOtpPayload(jobData.encryptedOtp)).toBe('654321');
    });

    it('emailWorker decrypts encryptedOtp, sends OTP mail, and reconciles dispatch marker', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const encryptedOtp = emailQueue.encryptOtpPayload('739201');
      const sendMailSpy = vi.fn().mockResolvedValueOnce({ messageId: 'msg-otp-1' });
      const markSpy = vi.spyOn(otpService, 'markOtpDispatched').mockResolvedValueOnce(true);

      const result = await processEmailJob(
        {
          type: 'otp_email',
          email: 'worker@example.com',
          name: 'Alex',
          encryptedOtp,
        },
        { sendMail: sendMailSpy } as any,
        'job-otp-1'
      );

      expect(result).toEqual({ messageId: 'msg-otp-1', email: 'worker@example.com' });
      expect(sendMailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'worker@example.com',
          subject: expect.stringContaining('739201'),
        })
      );
      expect(markSpy).toHaveBeenCalledWith(
        'worker@example.com',
        otpService.hashOtp('worker@example.com', '739201')
      );
    });

    it('rejects missing, short, and .env.example placeholder OTP_SECRET values in production', () => {
      expect(() => resolveOtpSecret({ NODE_ENV: 'production' })).toThrow('OTP_SECRET');
      expect(() =>
        resolveOtpSecret({
          NODE_ENV: 'production',
          OTP_SECRET: 'replace_with_a_strong_random_secret_in_production',
        })
      ).toThrow('OTP_SECRET');
      expect(() =>
        resolveOtpSecret({ NODE_ENV: 'production', OTP_SECRET: 'too-short' })
      ).toThrow('OTP_SECRET');

      const prodSecret = 'a_real_random_32_byte_secret_for_prod';
      expect(resolveOtpSecret({ NODE_ENV: 'production', OTP_SECRET: prodSecret })).toBe(prodSecret);
    });

    it('loads .env.production exclusively in production mode without reading dev .env', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiagent-env-'));
      fs.writeFileSync(path.join(tmpDir, '.env'), 'PORT=3000\nDEV_ONLY_FLAG=should_not_load\n');
      fs.writeFileSync(
        path.join(tmpDir, '.env.production'),
        'PORT=8080\nCORS_ORIGIN=https://prod.example.com\n'
      );
      vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);

      try {
        const prodEnv: Record<string, string | undefined> = {
          NODE_ENV: 'production',
          ENV_FILE: '.env.production',
        };
        const loadedFile = loadEnvironmentConfig(prodEnv);
        expect(loadedFile).toBe('.env.production');
        expect(prodEnv.NODE_ENV).toBe('production');
        expect(prodEnv.PORT).toBe('8080');
        expect(prodEnv.CORS_ORIGIN).toBe('https://prod.example.com');
        expect(prodEnv.DEV_ONLY_FLAG).toBeUndefined();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
