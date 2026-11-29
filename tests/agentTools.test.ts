import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  clearPendingBookingClaims,
  sendVerificationOtpTool,
  verifyOtpTool,
  scheduleEnquiryTool,
} from '../src/tools/index.js';
import * as otpService from '../src/services/otpService.js';
import * as emailQueue from '../src/queues/emailQueue.js';
import { redisClient } from '../src/services/redisClient.js';

function createToolRedisMock() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  const lists = new Map<string, string[]>();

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
  const lpushSpy = vi.spyOn(redisClient, 'lpush').mockImplementation(async (k: any, ...vals: any[]) => {
    const key = String(k);
    const list = lists.get(key) || [];
    list.unshift(...vals.map(String));
    lists.set(key, list);
    return list.length as any;
  });
  const ltrimSpy = vi.spyOn(redisClient, 'ltrim').mockImplementation(async (k: any, start: number, stop: number) => {
    const key = String(k);
    const list = lists.get(key) || [];
    lists.set(key, list.slice(start, stop + 1));
    return 'OK' as any;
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

    if (s.includes("'lrem'") && s.includes("'lpush'")) {
      const [listKey, metaKey, jsonKey] = keys;
      const [enquiryId, maxIdx, metaVal, claimJson, ttlSec] = args;
      const ttlNum = Number(ttlSec);
      if (!Number.isInteger(ttlNum) || ttlNum <= 0) {
        throw new Error(`ERR invalid expire time in index: ${ttlSec}`);
      }
      const currentList = (lists.get(listKey) || []).filter((id) => id !== enquiryId);
      currentList.unshift(enquiryId);
      lists.set(listKey, currentList.slice(0, Number(maxIdx) + 1));
      store.set(metaKey, metaVal);
      store.set(jsonKey, claimJson);
      ttls.set(metaKey, ttlNum);
      ttls.set(jsonKey, ttlNum);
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

  return { store, ttls, lists, getSpy, setSpy, delSpy, lpushSpy, ltrimSpy, evalSpy };
}

function seedVerifiedGrant(
  mock: ReturnType<typeof createToolRedisMock>,
  email: string,
  grantId = `grant-${email}`
): string {
  const normalized = email.toLowerCase().trim();
  mock.store.set(`verified_email:${normalized}`, 'true');
  mock.store.set(`verified_gen:${normalized}`, grantId);
  return grantId;
}

describe('Agent Tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPendingBookingClaims();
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
        mock.store.set(`otp:${email}`, h);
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

    it('should schedule enquiry, promise 24-hour response, and consume verified email once', async () => {
      const mock = createToolRedisMock();
      const grantId = seedVerifiedGrant(mock, 'john@example.com', 'grant-john');
      const consumeSpy = vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue(true);
      const queueSpy = vi.spyOn(emailQueue, 'enqueueLeadNotification').mockResolvedValue('job-lead-1' as any);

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
      expect(mock.lists.get('enquiries:list')).toEqual([parsed.enquiryId]);
      expect(consumeSpy).toHaveBeenCalledWith('john@example.com', grantId);
      const claimTtl = mock.ttls.get(`booking_claim:john@example.com:${grantId}`);
      expect(Number.isInteger(claimTtl)).toBe(true);
      expect(claimTtl).toBeGreaterThan(0);
      expect(claimTtl).toBeLessThanOrEqual(86400 * 30);
      await expect(redisClient.set('bad:ttl', '1', 'EX', 0)).rejects.toThrow('invalid expire time');
      expect(queueSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          enquiryId: parsed.enquiryId,
          name: 'John Doe',
          email: 'john@example.com',
        })
      );
    });

    it('reconciles consumeVerifiedEmail loss (even when verifiedKey was already deleted) using recorded completion', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      seedVerifiedGrant(mock, 'resume@example.com', 'grant-resume');
      const notifySpy = vi
        .spyOn(emailQueue, 'enqueueLeadNotification')
        .mockResolvedValue('job-lead-resume' as any);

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

      const enquiryWriteCalls = mock.setSpy.mock.calls.filter(([k]) =>
        String(k).startsWith('enquiry:')
      );
      const indexEvalCalls = mock.evalSpy.mock.calls.filter(([script]) =>
        String(script).includes("'lrem'")
      );
      expect(enquiryWriteCalls).toHaveLength(1);
      expect(indexEvalCalls).toHaveLength(1);
      expect(mock.lists.get('enquiries:list')).toEqual([firstRes.enquiryId]);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(consumeSpy).toHaveBeenCalledTimes(2);
    });

    it('reuses persisted enquiryId and retries only notification after enqueueLeadNotification fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      seedVerifiedGrant(mock, 'otherfail@example.com', 'grant-notify-retry');
      const consumeSpy = vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue(true);
      const notifySpy = vi
        .spyOn(emailQueue, 'enqueueLeadNotification')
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

      const enquiryWrites = mock.setSpy.mock.calls.filter(([k]) =>
        String(k).startsWith('enquiry:')
      );
      const indexOps = mock.evalSpy.mock.calls.filter(([script]) =>
        String(script).includes("'lrem'")
      );
      expect(enquiryWrites).toHaveLength(1);
      expect(indexOps).toHaveLength(1);
      expect(mock.lists.get('enquiries:list')).toEqual([failRes.enquiryId]);
      expect(notifySpy).toHaveBeenCalledTimes(2);
      expect(notifySpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ enquiryId: failRes.enquiryId })
      );
      expect(consumeSpy).toHaveBeenCalledTimes(1);
    });

    it('does not confirm or reuse ID if persisted enquiry expired/deleted from Redis before retry', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      seedVerifiedGrant(mock, 'vanished@example.com', 'grant-vanished');
      vi.spyOn(otpService, 'consumeVerifiedEmail')
        .mockRejectedValueOnce(new Error('Consume error'))
        .mockResolvedValueOnce(true);
      const notifySpy = vi
        .spyOn(emailQueue, 'enqueueLeadNotification')
        .mockResolvedValue('job-fresh' as any);

      const args = {
        name: 'Vanished User',
        email: 'vanished@example.com',
        phone: '+1 555-0400',
        reason: 'Check missing enquiry',
      };

      const first = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(first.status).toBe('error');
      expect(first.enquiryId).toBeTruthy();

      // Remove persisted enquiry before retry -> must create fresh enquiry instead of reusing deleted ID
      mock.store.delete(`enquiry:${first.enquiryId}`);

      const second = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(second.status).toBe('confirmed');
      expect(second.enquiryId).not.toBe(first.enquiryId);
      expect(notifySpy).toHaveBeenCalledTimes(2);
    });

    it('blocks competing bookings from claiming the same active verification grant', async () => {
      const mock = createToolRedisMock();
      seedVerifiedGrant(mock, 'shared@example.com', 'grant-shared');
      vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue(true);

      let notifyFirstInNotify!: () => void;
      const firstReachedNotify = new Promise<void>((resolve) => {
        notifyFirstInNotify = resolve;
      });
      let releaseFirstNotify!: () => void;
      const letFirstNotifyFinish = new Promise<void>((resolve) => {
        releaseFirstNotify = resolve;
      });

      const notifySpy = vi
        .spyOn(emailQueue, 'enqueueLeadNotification')
        .mockImplementationOnce(async () => {
          notifyFirstInNotify();
          await letFirstNotifyFinish;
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

      await firstReachedNotify;

      // Competing Booking B racing on the same email (different details) while grant is held
      const bookingB = scheduleEnquiryTool.invoke({
        name: 'Alice',
        email: 'shared@example.com',
        phone: '+1 555-2222',
        reason: 'Project Beta',
      });

      releaseFirstNotify();
      const [resA, resB] = [JSON.parse(await bookingA), JSON.parse(await bookingB)];
      expect(resA.status).toBe('confirmed');
      expect(resB.status).toBe('error');
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(mock.lists.get('enquiries:list')).toEqual([resA.enquiryId]);
    });

    it('allows a fresh grant with different details without clobbering an incomplete claim from an earlier grant', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      const email = 'multi-grant@example.com';

      // Grant 1 persists enquiry 1, then fails notification
      seedVerifiedGrant(mock, email, 'grant-1');
      const notifySpy = vi
        .spyOn(emailQueue, 'enqueueLeadNotification')
        .mockRejectedValueOnce(new Error('Transient SMTP error'))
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
      expect(mock.store.get(`verified_email:${email}`)).toBe('true');
      expect(mock.store.get(`verified_gen:${email}`)).toBe('grant-3');
      expect(notifySpy).toHaveBeenCalledTimes(3);
    });

    it('deduplicates enquiries:list when an earlier index call fails and rejects expired/mismatched Lua claims', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      const email = 'index-retry@example.com';
      seedVerifiedGrant(mock, email, 'grant-idx');
      vi.spyOn(emailQueue, 'enqueueLeadNotification').mockResolvedValue('job-idx' as any);

      // Simulate INDEX_ENQUIRY_LUA failing before insertion on Attempt 1
      const baseEval = mock.evalSpy.getMockImplementation()!;
      let failNextIndex = true;
      mock.evalSpy.mockImplementation(async (...args: any[]) => {
        if (failNextIndex && String(args[0]).includes("'lrem'")) {
          failNextIndex = false;
          throw new Error('Redis index blip');
        }
        return baseEval(...(args as [any, any, ...any[]]));
      });

      const args = {
        name: 'Index User',
        email,
        phone: '+1 555-0900',
        reason: 'Index check',
      };
      const attempt1 = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(attempt1.status).toBe('error');
      expect(mock.lists.get('enquiries:list')).toBeUndefined();

      const attempt2 = JSON.parse(await scheduleEnquiryTool.invoke(args));
      expect(attempt2.status).toBe('confirmed');
      expect(mock.lists.get('enquiries:list')).toEqual([attempt2.enquiryId]);

      // Direct CLAIM_BOOKING_LUA guard refuses expired/missing verification or mismatched grant
      const expiredClaimRes = (await redisClient.eval(
        "local claimMeta = redis.call('get', KEYS[3]) if claimMeta then return {'EXISTING'} end if redis.call('get', KEYS[1]) ~= 'true' then return {'UNVERIFIED', ''} end return {'CLAIMED'}",
        5,
        `verified_email:${email}`,
        `verified_gen:${email}`,
        `booking_claim_meta:${email}:grant-other`,
        `booking_claim:${email}:grant-other`,
        `booking_retry:${email}:fp-other`,
        'grant-other',
        'meta',
        'json',
        '60'
      )) as [string, string];
      expect(expiredClaimRes[0]).toBe('UNVERIFIED');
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
      expect(mock.store.has('lead_notified-enq-123')).toBe(false);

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
  });
});
