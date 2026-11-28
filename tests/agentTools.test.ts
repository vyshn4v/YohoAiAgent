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

  const getSpy = vi.spyOn(redisClient, 'get').mockImplementation(async (k: any) => store.get(String(k)) ?? null);
  const setSpy = vi
    .spyOn(redisClient, 'set')
    .mockImplementation(async (k: any, v: any, ...args: any[]) => {
      const key = String(k);
      store.set(key, String(v));
      const exIdx = args.indexOf('EX');
      if (exIdx !== -1) ttls.set(key, Number(args[exIdx + 1]));
      return 'OK' as any;
    });
  const delSpy = vi.spyOn(redisClient, 'del').mockImplementation(async (...keys: any[]) => {
    let deleted = 0;
    for (const k of keys) {
      if (store.delete(String(k))) deleted++;
    }
    return deleted as any;
  });
  const lpushSpy = vi.spyOn(redisClient, 'lpush').mockResolvedValue(1 as any);
  const ltrimSpy = vi.spyOn(redisClient, 'ltrim').mockResolvedValue('OK' as any);
  const evalSpy = vi.spyOn(redisClient, 'eval').mockImplementation(async (script: any, numKeys: any, ...rest: any[]) => {
    const keyCount = Number(numKeys);
    const keys = rest.slice(0, keyCount).map(String);
    const args = rest.slice(keyCount).map(String);
    if (String(script).includes("'CLAIMED'")) {
      const [metaKey, jsonKey] = keys;
      const [metaVal, claimJson, ttlSec, currentGen] = args;
      const existingMeta = store.get(metaKey);
      if (existingMeta) {
        const match = existingMeta.match(/^(\d)\|([^|]*)\|/);
        if (match && (match[1] === '0' || match[2] === currentGen)) {
          return ['EXISTING', store.get(jsonKey) || ''] as any;
        }
      }
      store.set(metaKey, metaVal);
      store.set(jsonKey, claimJson);
      ttls.set(metaKey, Number(ttlSec));
      ttls.set(jsonKey, Number(ttlSec));
      return ['CLAIMED', claimJson] as any;
    }
    return 1 as any;
  });

  return { store, ttls, getSpy, setSpy, delSpy, lpushSpy, ltrimSpy, evalSpy };
}

describe('Agent Tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPendingBookingClaims();
  });

  describe('sendVerificationOtpTool', () => {
    it('should generate OTP, store in Redis, enqueue BullMQ email job, and mark dispatched', async () => {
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
      expect(queueSpy).toHaveBeenCalledWith('test@domain.com', expect.any(String), 'Alex');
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

    it('rolls back the stored OTP challenge if enqueueOtpEmail fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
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
      vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(true);
      const consumeSpy = vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue();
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
      expect(mock.ltrimSpy).toHaveBeenCalledWith('enquiries:list', 0, 999);
      expect(consumeSpy).toHaveBeenCalledWith('john@example.com');
      expect(mock.ttls.get('booking_claim:john@example.com')).toBeLessThanOrEqual(86400 * 30);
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
        .mockResolvedValueOnce();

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
      expect(enquiryWriteCalls).toHaveLength(1);
      expect(mock.lpushSpy).toHaveBeenCalledTimes(1);
      expect(mock.ltrimSpy).toHaveBeenCalledTimes(1);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(consumeSpy).toHaveBeenCalledTimes(2);
    });

    it('reuses persisted enquiryId and retries only notification after enqueueLeadNotification fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(true);
      const consumeSpy = vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue();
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
      expect(enquiryWrites).toHaveLength(1);
      expect(mock.lpushSpy).toHaveBeenCalledTimes(1);
      expect(mock.ltrimSpy).toHaveBeenCalledTimes(1);
      expect(notifySpy).toHaveBeenCalledTimes(2);
      expect(notifySpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ enquiryId: failRes.enquiryId })
      );
      expect(consumeSpy).toHaveBeenCalledTimes(1);
    });

    it('does not confirm or reuse ID if persisted enquiry expired/deleted from Redis before retry', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = createToolRedisMock();
      vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(true);
      vi.spyOn(otpService, 'consumeVerifiedEmail')
        .mockRejectedValueOnce(new Error('Consume error'))
        .mockResolvedValueOnce();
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
      vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(true);
      vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue();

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
      // Release A after queuing B via same mutex/Redis state so B sees A's completion/claim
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
      expect(mock.lpushSpy).toHaveBeenCalledTimes(1);
    });
  });
});
