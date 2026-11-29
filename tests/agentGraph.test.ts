import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChatOpenAI } from '@langchain/openai';
import { HumanMessage, AIMessage } from '@langchain/core/messages';
import { agentGraph } from '../src/agent/graph.js';
import { getGoogleGenAiClient } from '../src/agent/nodes.js';
import * as otpService from '../src/services/otpService.js';
import * as emailQueue from '../src/queues/emailQueue.js';
import * as pgVectorService from '../src/services/pgVectorService.js';
import { redisClient } from '../src/services/redisClient.js';
import { clearPendingBookingClaims } from '../src/tools/index.js';

describe('LangGraph Agent Multi-Node Orchestration', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPendingBookingClaims();
  });

  it('should process a profile inquiry through RAG nodes and respond with job details', async () => {
    const ai = getGoogleGenAiClient();
    vi.spyOn(ai.decisions, 'create').mockResolvedValueOnce({
      answers: { intent: { type: 'choice', choice: 'knowledge_query', confidence: 0.99 } },
    } as any);
    vi.spyOn(pgVectorService, 'searchResumeChunks').mockResolvedValueOnce([
      {
        id: 'chunk-graph-1',
        chunkIndex: 0,
        title: 'Technical Skills & Experience',
        content: 'Full-Stack & AI Engineer specializing in TypeScript, Node.js, Python, LangGraph, PostgreSQL pgvector, and Redis.',
        metadata: { source: 'resume.pdf' },
        similarity: 0.94,
      },
    ]);
    vi.spyOn(ChatOpenAI.prototype, 'invoke').mockResolvedValueOnce(
      new AIMessage('Vyshnav works with TypeScript, Node.js, Python, LangGraph, PostgreSQL pgvector, and Redis.') as any
    );

    const result = await agentGraph.invoke({
      messages: [new HumanMessage('What are your main technical skills and experience?')],
    });

    expect(result.intent).toBe('profile_query');
    expect(result.retrievedDocs).toBeDefined();
    expect(result.retrievedDocs.length).toBeGreaterThan(0);

    const lastMsg = result.messages[result.messages.length - 1];
    const content = typeof lastMsg.content === 'string' ? lastMsg.content : '';

    expect(content).toContain('LangGraph');
  });

  it('should route scheduling requests to the enquiry coordinator node', async () => {
    const ai = getGoogleGenAiClient();
    vi.spyOn(ai.decisions, 'create').mockResolvedValueOnce({
      answers: { intent: { type: 'choice', choice: 'schedule_enquiry', confidence: 0.99 } },
    } as any);
    vi.spyOn(ChatOpenAI.prototype, 'withStructuredOutput').mockReturnValueOnce({
      invoke: vi.fn().mockResolvedValue({
        name: null,
        email: null,
        phone: null,
        reason: 'schedule a meeting',
        otp: null,
        action: 'request_info',
      }),
    } as any);

    const result = await agentGraph.invoke({
      messages: [new HumanMessage('I would like to schedule a meeting with you.')],
    });

    expect(result.intent).toBe('schedule_enquiry');

    const lastMsg = result.messages[result.messages.length - 1];
    const content = typeof lastMsg.content === 'string' ? lastMsg.content : '';

    expect(content).toContain('24 hours');
    expect(content.toLowerCase()).toContain('email');
  });

  it('should require all details and trigger OTP dispatch when name, email, phone, and reason are given', async () => {
    const ai = getGoogleGenAiClient();
    vi.spyOn(ai.decisions, 'create').mockResolvedValue({
      answers: { intent: { type: 'choice', choice: 'schedule_enquiry', confidence: 0.99 } },
    } as any);
    vi.spyOn(ChatOpenAI.prototype, 'withStructuredOutput')
      .mockReturnValueOnce({
        invoke: vi.fn().mockResolvedValue({
          name: 'Alice',
          email: 'client@example.com',
          phone: null,
          reason: 'consultation',
          otp: null,
          action: 'request_info',
        }),
      } as any)
      .mockReturnValueOnce({
        invoke: vi.fn().mockResolvedValue({
          name: 'Alice',
          email: 'client@example.com',
          phone: '+1 555-0100',
          reason: 'discuss an AI project',
          otp: null,
          action: 'schedule',
        }),
      } as any);

    vi.spyOn(redisClient, 'get').mockResolvedValue(null);
    vi.spyOn(redisClient, 'eval').mockResolvedValue(1 as any);
    vi.spyOn(otpService, 'storeHashedOtp').mockResolvedValue('fakehash');
    vi.spyOn(otpService, 'markOtpDispatched').mockResolvedValue(true);
    vi.spyOn(otpService, 'hasDispatchedOtp').mockResolvedValue(false);
    vi.spyOn(emailQueue, 'enqueueOtpEmail').mockResolvedValue('job-123' as any);
    vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(false);
    vi.spyOn(otpService, 'getVerificationGeneration').mockResolvedValue('');

    const partialResult = await agentGraph.invoke({
      messages: [
        new HumanMessage('I want to schedule a consultation'),
        new HumanMessage('My email is client@example.com and my name is Alice'),
      ],
    });
    const partialMsg = String(partialResult.messages[partialResult.messages.length - 1].content).toLowerCase();
    expect(partialMsg).toContain('phone');

    const result = await agentGraph.invoke({
      messages: [
        new HumanMessage(
          'My name is Alice, email is client@example.com, phone is +1 555-0100, and reason is to discuss an AI project'
        ),
      ],
    });

    expect(result.intent).toBe('schedule_enquiry');
    const lastMsg = result.messages[result.messages.length - 1];
    const content = typeof lastMsg.content === 'string' ? lastMsg.content : '';

    expect(content).toContain('verification code');
    expect(content).toContain('client@example.com');
  });

  it('should handle OTP verification and guide user to complete booking', async () => {
    const ai = getGoogleGenAiClient();
    vi.spyOn(ai.decisions, 'create').mockResolvedValueOnce({
      answers: { intent: { type: 'choice', choice: 'schedule_enquiry', confidence: 0.99 } },
    } as any);
    vi.spyOn(ChatOpenAI.prototype, 'withStructuredOutput').mockReturnValueOnce({
      invoke: vi.fn().mockResolvedValue({
        name: 'Alice',
        email: 'client@example.com',
        phone: '+1 555-0100',
        reason: 'Discuss consulting project',
        otp: '654321',
        action: 'verify_otp',
      }),
    } as any);

    const store = new Map<string, string>([
      ['verified_email:client@example.com', 'true'],
      ['verified_gen:client@example.com', 'grant-graph-1'],
    ]);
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
        const [, metaKey, jsonKey] = keys;
        const [, , metaVal, claimJson] = args;
        store.set(metaKey, metaVal);
        store.set(jsonKey, claimJson);
        return 1 as any;
      }
      return 1 as any;
    });

    vi.spyOn(otpService, 'verifyEnteredOtp').mockResolvedValue({
      success: true,
      message: 'Email successfully verified!',
    });
    vi.spyOn(otpService, 'isEmailVerified').mockResolvedValue(true);
    vi.spyOn(otpService, 'getVerificationGeneration').mockResolvedValue('grant-graph-1');
    vi.spyOn(otpService, 'consumeVerifiedEmail').mockResolvedValue(true);
    const leadNotifySpy = vi
      .spyOn(emailQueue, 'enqueueLeadNotification')
      .mockResolvedValue('job-lead' as any);

    const result = await agentGraph.invoke({
      messages: [
        new HumanMessage('My name is Alice and my email is client@example.com'),
        new AIMessage('A verification code has been dispatched to client@example.com. Please enter the 6-digit code.'),
        new HumanMessage('Here is my verification code: 654321'),
      ],
      leadInfo: {
        email: 'client@example.com',
        name: 'Alice',
        phone: '+1 555-0100',
        reason: 'Discuss consulting project',
      },
    });

    const lastMsg = result.messages[result.messages.length - 1];
    const content = typeof lastMsg.content === 'string' ? lastMsg.content : '';

    expect(leadNotifySpy).toHaveBeenCalledTimes(1);
    expect(content).toContain('successfully verified');
    expect(content).toContain('24 hours');
  });
});
