import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChatOpenAI } from '@langchain/openai';
import { HumanMessage } from '@langchain/core/messages';
import { agentGraph } from '../src/agent/graph.js';
import { getGoogleGenAiClient } from '../src/agent/nodes.js';
import * as otpService from '../src/services/otpService.js';
import * as emailQueue from '../src/queues/emailQueue.js';
import { redisClient } from '../src/services/redisClient.js';
import { clearPendingBookingClaims } from '../src/tools/index.js';

describe('End-to-End AI Multi-Turn Scheduling', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPendingBookingClaims();
  });

  it('should enforce name requirement, extract phone and reason, verify OTP and book', async () => {
    const store = new Map<string, string>();
    const lists = new Map<string, string[]>();

    vi.spyOn(redisClient, 'get').mockImplementation(async (k: any) => store.get(String(k)) ?? null);
    vi.spyOn(redisClient, 'set').mockImplementation(async (k: any, v: any) => {
      store.set(String(k), String(v));
      return 'OK' as any;
    });
    vi.spyOn(redisClient, 'del').mockImplementation(async (...keys: any[]) => {
      keys.forEach((k) => store.delete(String(k)));
      return keys.length as any;
    });
    vi.spyOn(redisClient, 'eval').mockImplementation(async (script: any, numKeys: any, ...rest: any[]) => {
      const s = String(script);
      const keyCount = Number(numKeys);
      const keys = rest.slice(0, keyCount).map(String);
      const args = rest.slice(keyCount).map(String);
      if (s.includes("'CLAIMED'")) {
        const [verifiedKey, verifiedGenKey, metaKey, jsonKey, retryKey] = keys;
        const [expectedGrant, metaVal, claimJson] = args;
        if (store.has(metaKey)) return ['EXISTING', store.get(jsonKey) || ''] as any;
        if (store.get(verifiedKey) !== 'true') return ['UNVERIFIED', ''] as any;
        if ((store.get(verifiedGenKey) || '') !== expectedGrant) return ['GRANT_MISMATCH', ''] as any;
        store.set(metaKey, metaVal);
        store.set(jsonKey, claimJson);
        store.set(retryKey, expectedGrant);
        return ['CLAIMED', claimJson] as any;
      }
      if (s.includes("'lrem'")) {
        const [listKey, metaKey, jsonKey] = keys;
        const [enquiryId, maxIdx, metaVal, claimJson] = args;
        const list = (lists.get(listKey) || []).filter((id) => id !== enquiryId);
        list.unshift(enquiryId);
        lists.set(listKey, list.slice(0, Number(maxIdx) + 1));
        store.set(metaKey, metaVal);
        store.set(jsonKey, claimJson);
        return 1 as any;
      }
      return 1 as any;
    });

    // Stub Decision AI & structured extractor so E2E runs deterministically without live Gemini requests
    const ai = getGoogleGenAiClient();
    vi.spyOn(ai.decisions, 'create').mockResolvedValue({
      answers: { intent: { type: 'choice', choice: 'schedule_enquiry', confidence: 0.99 } },
    } as any);

    vi.spyOn(ChatOpenAI.prototype, 'withStructuredOutput').mockReturnValue({
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          name: null,
          email: 'vyshnavpcnaravoor@gmail.com',
          phone: null,
          reason: 'connect with him',
          otp: null,
          action: 'request_info',
        })
        .mockResolvedValueOnce({
          name: 'Vyshnav',
          email: 'vyshnavpcnaravoor@gmail.com',
          phone: '+91 9876543210',
          reason: 'discuss an AI agent project',
          otp: null,
          action: 'schedule',
        })
        .mockResolvedValueOnce({
          name: 'Vyshnav',
          email: 'vyshnavpcnaravoor@gmail.com',
          phone: '+91 9876543210',
          reason: 'discuss an AI agent project',
          otp: null,
          action: 'schedule',
        })
        .mockResolvedValueOnce({
          name: 'Vyshnav',
          email: 'vyshnavpcnaravoor@gmail.com',
          phone: '+91 9876543210',
          reason: 'discuss an AI agent project',
          otp: '654321',
          action: 'verify_otp',
        }),
    } as any);

    let emailVerified = false;
    let verificationGrant = '';
    vi.spyOn(otpService, 'storeHashedOtp').mockResolvedValue('fakehash');
    vi.spyOn(otpService, 'markOtpDispatched').mockResolvedValue(true);
    vi.spyOn(otpService, 'hasDispatchedOtp')
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    vi.spyOn(otpService, 'isEmailVerified').mockImplementation(async () => emailVerified);
    vi.spyOn(otpService, 'getVerificationGeneration').mockImplementation(async () => verificationGrant);
    vi.spyOn(otpService, 'verifyEnteredOtp').mockImplementation(async (email, otp) => {
      if (email.toLowerCase().trim() === 'vyshnavpcnaravoor@gmail.com' && otp.trim() === '654321') {
        emailVerified = true;
        verificationGrant = 'grant-e2e-654321';
        store.set('verified_email:vyshnavpcnaravoor@gmail.com', 'true');
        store.set('verified_gen:vyshnavpcnaravoor@gmail.com', verificationGrant);
        return { success: true, message: 'Email successfully verified!' };
      }
      return { success: false, message: 'Invalid code.' };
    });
    vi.spyOn(otpService, 'consumeVerifiedEmail').mockImplementation(async () => {
      emailVerified = false;
      store.delete('verified_email:vyshnavpcnaravoor@gmail.com');
      return true;
    });

    const enqueueOtpSpy = vi.spyOn(emailQueue, 'enqueueOtpEmail').mockResolvedValue('job-1' as any);
    let verifiedAtNotificationTime = false;
    const leadNotifySpy = vi
      .spyOn(emailQueue, 'enqueueLeadNotification')
      .mockImplementation(async () => {
        verifiedAtNotificationTime = emailVerified;
        return 'job-2' as any;
      });

    // Turn 1: Providing email only without name
    const res1 = await agentGraph.invoke({
      messages: [new HumanMessage('i need to connect with him my email : vyshnavpcnaravoor@gmail.com')],
    });
    const reply1 = String(res1.messages[res1.messages.length - 1].content);
    expect(reply1.toLowerCase()).toContain('name');
    expect(leadNotifySpy).not.toHaveBeenCalled();

    // Turn 2: Providing name, phone, and reason
    const res2 = await agentGraph.invoke({
      messages: [
        ...res1.messages,
        new HumanMessage('My name is Vyshnav, phone is +91 9876543210, and I want to discuss an AI agent project'),
      ],
      leadInfo: res1.leadInfo,
    });
    const reply2 = String(res2.messages[res2.messages.length - 1].content);
    expect(reply2.toLowerCase()).toContain('verification code');
    expect(enqueueOtpSpy).toHaveBeenCalledTimes(1);
    expect(leadNotifySpy).not.toHaveBeenCalled();

    // Turn 2b: Unverified follow-up after dispatch while hasDispatchedOtp returns true
    const res2b = await agentGraph.invoke({
      messages: [
        ...res2.messages,
        new HumanMessage('Please confirm if my consultation booking is ready'),
      ],
      leadInfo: res2.leadInfo,
    });
    expect(res2b.uiAction?.type).toBe('otp_input');
    expect(enqueueOtpSpy).toHaveBeenCalledTimes(1);
    expect(leadNotifySpy).not.toHaveBeenCalled();

    // Turn 3: User enters 6-digit code
    const res3 = await agentGraph.invoke({
      messages: [
        ...res2b.messages,
        new HumanMessage('Here is my verification code: 654321'),
      ],
      leadInfo: res2b.leadInfo,
    });
    const reply3 = String(res3.messages[res3.messages.length - 1].content);

    expect(leadNotifySpy).toHaveBeenCalledTimes(1);
    expect(verifiedAtNotificationTime).toBe(true);
    expect(reply3).toContain('24 hours');
  });
});
