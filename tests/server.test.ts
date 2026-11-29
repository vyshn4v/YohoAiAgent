import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { app } from '../src/server.js';
import { agentGraph, GRAPH_RUN_NAME } from '../src/agent/graph.js';
import * as ingestModule from '../src/scripts/ingestResumePdf.js';
import { redisClient } from '../src/services/redisClient.js';
import * as sessionStore from '../src/http/sessionStore.js';
import * as enquiryService from '../src/services/enquiryService.js';
import { Server } from 'http';

describe('Express REST API Endpoints', () => {
  let server: Server;
  let baseUrl: string;
  const originalAdminApiKey = process.env.ADMIN_API_KEY;
  const rateCounts = new Map<string, number>();

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const address = server.address() as any;
        baseUrl = `http://localhost:${address.port}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    rateCounts.clear();
    vi.spyOn(redisClient, 'eval').mockImplementation(async (script: any, numKeys: any, ...rest: any[]) => {
      const s = String(script);
      if (s.includes('pexpire') && s.includes("'incr'")) {
        const key = String(rest[0] || '');
        const next = (rateCounts.get(key) || 0) + 1;
        rateCounts.set(key, next);
        return next as any;
      }
      return 1 as any;
    });
  });

  afterEach(() => {
    if (originalAdminApiKey === undefined) {
      delete process.env.ADMIN_API_KEY;
    } else {
      process.env.ADMIN_API_KEY = originalAdminApiKey;
    }
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('GET /api/docs.json should serve OpenAPI JSON schema', async () => {
    const res = await fetch(`${baseUrl}/api/docs.json`);
    expect(res.status).toBe(200);

    const doc = await res.json();
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.info.title).toContain('Portfolio AI Agent');
    expect(doc.paths['/api/chat']).toBeDefined();
    expect(doc.paths['/api/chat/stream']).toBeDefined();
    expect(doc.paths['/api/health']).toBeDefined();
    expect(doc.paths['/api/enquiries']).toBeDefined();
  });

  it('GET /api/docs should serve Swagger UI HTML', async () => {
    const res = await fetch(`${baseUrl}/api/docs/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('swagger-ui');
  });

  it('GET /api/health should return health status of services', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.status).toBe('healthy');
    expect(data.services).toBeDefined();
    expect(data.services.redis).toBeDefined();
    expect(data.services.pgvector).toBeDefined();
    expect(data.services.openrouter).toBeDefined();
  });

  it('POST /api/chat should validate missing message body', async () => {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe('Message string is required.');
  });

  it('validates conversationId across POST/GET chat routes before session lookup or SSE headers', async () => {
    const sessionGetSpy = vi.spyOn(sessionStore, 'getConversationSession');
    const lockSpy = vi.spyOn(sessionStore, 'withConversationLock');

    for (const badId of ['', '   ', 123, null, ['a', 'b'], 'global_fence:evil', 'x'.repeat(129)]) {
      const postRes = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hi', conversationId: badId }),
      });
      expect(postRes.status).toBe(400);
      expect(postRes.headers.get('content-type')).toContain('application/json');

      const streamPostRes = await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hi', conversationId: badId }),
      });
      expect(streamPostRes.status).toBe(400);
      expect(streamPostRes.headers.get('content-type')).not.toContain('text/event-stream');
    }

    const oversizedMessageRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'a'.repeat(4001), conversationId: 'valid-conv-1' }),
    });
    expect(oversizedMessageRes.status).toBe(400);

    const emptyQueryStream = await fetch(`${baseUrl}/api/chat/stream?message=hi&conversationId=`);
    expect(emptyQueryStream.status).toBe(400);
    expect(emptyQueryStream.headers.get('content-type')).not.toContain('text/event-stream');

    const whitespaceQueryStream = await fetch(
      `${baseUrl}/api/chat/stream?message=hi&conversationId=%20%20`
    );
    expect(whitespaceQueryStream.status).toBe(400);

    expect(sessionGetSpy).not.toHaveBeenCalled();
    expect(lockSpy).not.toHaveBeenCalled();

    // Trims valid non-empty conversationId consistently across lock and session retrieval
    vi.spyOn(redisClient, 'eval').mockResolvedValue(1 as any);
    sessionGetSpy.mockResolvedValueOnce({
      messages: [],
      leadInfo: {},
      isVerified: false,
      updatedAt: Date.now(),
    });
    vi.spyOn(sessionStore, 'saveConversationSession').mockResolvedValueOnce();
    vi.spyOn(agentGraph, 'invoke').mockResolvedValueOnce({
      intent: 'greeting',
      messages: [new AIMessage('Hi there!')],
      leadInfo: {},
      isVerified: false,
      uiAction: null,
    } as any);

    const trimmedRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: '  trimmed-conv-1  ' }),
    });
    expect(trimmedRes.status).toBe(200);
    const trimmedBody = await trimmedRes.json();
    expect(trimmedBody.conversationId).toBe('trimmed-conv-1');
    expect(lockSpy).toHaveBeenCalledWith('trimmed-conv-1', expect.any(Function));
    expect(sessionGetSpy).toHaveBeenCalledWith('trimmed-conv-1');
  });

  it('POST /api/chat/stream should stream SSE tokens and non-empty done reply with CORS headers', async () => {
    vi.spyOn(sessionStore, 'withConversationLock').mockImplementationOnce(async (_id, fn) => fn());
    vi.spyOn(sessionStore, 'getConversationSession').mockResolvedValueOnce({
      messages: [],
      leadInfo: {},
      isVerified: false,
      updatedAt: Date.now(),
    });
    vi.spyOn(sessionStore, 'saveConversationSession').mockResolvedValueOnce();
    vi.spyOn(agentGraph, 'streamEvents').mockImplementationOnce(async function* () {
      yield { event: 'on_chain_start', metadata: { langgraph_node: 'decision_router' } } as any;
      yield {
        event: 'on_chain_end',
        name: GRAPH_RUN_NAME,
        data: {
          output: {
            intent: 'greeting',
            leadInfo: {},
            isVerified: false,
            uiAction: null,
            messages: [new AIMessage('Hello from Yoho!')],
          },
        },
      } as any;
    } as any);

    const res = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://portfolio-frontend.example.com',
      },
      body: JSON.stringify({
        message: 'hello',
        conversationId: 'sse-session-1',
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://portfolio-frontend.example.com'
    );
    expect(res.headers.get('cache-control')).toContain('no-cache');

    const fullText = await res.text();
    expect(fullText).toContain('event: status');
    expect(fullText).toContain('event: token');
    expect(fullText).toContain('event: done');

    const doneMatch = fullText.match(/event: done\ndata: (.+)\n/);
    expect(doneMatch).toBeTruthy();
    const donePayload = JSON.parse(doneMatch![1]);
    expect(donePayload.conversationId).toBe('sse-session-1');
    expect(donePayload.reply).toBe('Hello from Yoho!');
  });

  it('GET /api/chat/stream should stream SSE for native EventSource requests with subdomain CORS', async () => {
    vi.spyOn(sessionStore, 'withConversationLock').mockImplementationOnce(async (_id, fn) => fn());
    vi.spyOn(sessionStore, 'getConversationSession').mockResolvedValueOnce({
      messages: [],
      leadInfo: {},
      isVerified: false,
      updatedAt: Date.now(),
    });
    vi.spyOn(sessionStore, 'saveConversationSession').mockResolvedValueOnce();
    vi.spyOn(agentGraph, 'streamEvents').mockImplementationOnce(async function* () {
      yield { event: 'on_chain_start', metadata: { langgraph_node: 'decision_router' } } as any;
      yield {
        event: 'on_chain_end',
        name: GRAPH_RUN_NAME,
        data: {
          output: {
            intent: 'greeting',
            leadInfo: {},
            isVerified: false,
            uiAction: null,
            messages: [new AIMessage('Hi via GET SSE!')],
          },
        },
      } as any;
    } as any);

    const res = await fetch(
      `${baseUrl}/api/chat/stream?message=hi&conversationId=sse-session-2`,
      {
        headers: {
          Origin: 'https://subdomain.mywebsite.org',
        },
      }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://subdomain.mywebsite.org'
    );

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const { value } = await reader!.read();
    const chunkText = new TextDecoder().decode(value);
    expect(chunkText).toContain('event: status');
    await reader?.cancel();
  });

  it('POST /api/chat should return agent reply and intent', async () => {
    vi.spyOn(sessionStore, 'withConversationLock').mockImplementationOnce(async (_id, fn) => fn());
    vi.spyOn(sessionStore, 'getConversationSession').mockResolvedValueOnce({
      messages: [],
      leadInfo: {},
      isVerified: false,
      updatedAt: Date.now(),
    });
    vi.spyOn(sessionStore, 'saveConversationSession').mockResolvedValueOnce();
    vi.spyOn(agentGraph, 'invoke').mockResolvedValueOnce({
      intent: 'profile_query',
      messages: [new AIMessage('Vyshnav uses TypeScript, LangGraph, and PostgreSQL pgvector.')],
      leadInfo: {},
      isVerified: false,
      uiAction: null,
      retrievedDocs: [{ id: '1', score: 0.9, text: 'TypeScript', metadata: {} }],
    } as any);

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Tell me about your tech stack',
        conversationId: 'test-session-123',
      }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.reply).toContain('LangGraph');
    expect(data.conversationId).toBe('test-session-123');
    expect(data.intent).toBe('profile_query');
  });

  it('enforces Redis-backed per-IP rate limiting on chat routes with 429 and returns 503 when Redis fails', async () => {
    for (let i = 0; i < 30; i++) {
      const ok = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(ok.status).toBe(400);
    }

    const throttled = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: 'rate-limit-1' }),
    });
    expect(throttled.status).toBe(429);

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(redisClient, 'eval').mockRejectedValueOnce(new Error('Redis rate limiter offline'));
    const unavailable = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: 'rate-limit-2' }),
    });
    expect(unavailable.status).toBe(503);
  });

  it('requires ADMIN_API_KEY on GET /api/enquiries and POST /api/ingest and reads enquiries from Postgres', async () => {
    delete process.env.ADMIN_API_KEY;
    const unconfiguredRes = await fetch(`${baseUrl}/api/enquiries`);
    expect(unconfiguredRes.status).toBe(503);

    process.env.ADMIN_API_KEY = 'super-secret-admin-key';
    const unauthorizedRes = await fetch(`${baseUrl}/api/ingest`, { method: 'POST' });
    expect(unauthorizedRes.status).toBe(401);

    const wrongKeyRes = await fetch(`${baseUrl}/api/enquiries`, {
      headers: { 'x-api-key': 'wrong-key' },
    });
    expect(wrongKeyRes.status).toBe(401);

    const listSpy = vi.spyOn(enquiryService, 'listEnquiries').mockResolvedValueOnce({
      enquiries: [
        {
          id: 'id-1',
          name: 'Alice',
          email: 'alice@example.com',
          phone: '+1 555-0100',
          reason: 'AI architecture consultation',
          status: 'confirmed',
          createdAt: '2026-11-29T10:00:00.000Z',
        },
      ],
      total: 1,
    });

    const okRes = await fetch(`${baseUrl}/api/enquiries`, {
      headers: { 'x-api-key': 'super-secret-admin-key' },
    });
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(listSpy).toHaveBeenCalledWith(1, 50);
    expect(body.count).toBe(1);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(50);
    expect(body.hasMore).toBe(false);
    expect(body.enquiries[0].name).toBe('Alice');
  });

  it('permits X-API-Key on CORS preflight and supports paginated /api/enquiries and /api/ingest non-2xx errors', async () => {
    process.env.ADMIN_API_KEY = 'super-secret-admin-key';

    const preflightRes = await fetch(`${baseUrl}/api/enquiries`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://portfolio-frontend.example.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'X-API-Key, Content-Type',
      },
    });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-origin')).toBe(
      'https://portfolio-frontend.example.com'
    );
    expect(preflightRes.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'x-api-key'
    );

    const listSpy = vi.spyOn(enquiryService, 'listEnquiries').mockResolvedValueOnce({
      enquiries: [
        {
          id: 'id-3',
          name: 'Carol',
          email: 'carol@example.com',
          phone: '+1 555-0103',
          reason: 'Project chat',
          status: 'confirmed',
          createdAt: '2026-11-29T10:03:00.000Z',
        },
        {
          id: 'id-4',
          name: 'Dave',
          email: 'dave@example.com',
          phone: '+1 555-0104',
          reason: 'Hiring enquiry',
          status: 'confirmed',
          createdAt: '2026-11-29T10:04:00.000Z',
        },
      ],
      total: 5,
    });

    const pageRes = await fetch(`${baseUrl}/api/enquiries?page=2&limit=2`, {
      headers: { 'x-api-key': 'super-secret-admin-key' },
    });
    expect(pageRes.status).toBe(200);
    const pageBody = await pageRes.json();
    expect(listSpy).toHaveBeenCalledWith(2, 2);
    expect(pageBody).toMatchObject({
      count: 2,
      page: 2,
      limit: 2,
      total: 5,
      totalPages: 3,
      hasMore: true,
      nextPage: 3,
    });

    const badLimitRes = await fetch(`${baseUrl}/api/enquiries?page=1&limit=101`, {
      headers: { 'x-api-key': 'super-secret-admin-key' },
    });
    expect(badLimitRes.status).toBe(400);

    vi.spyOn(ingestModule, 'ingestResumePdf').mockResolvedValueOnce({
      success: false,
      count: 0,
      message: 'No resume PDF found.',
    });
    const failedIngestRes = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'x-api-key': 'super-secret-admin-key' },
    });
    expect(failedIngestRes.status).toBe(500);
    const failedIngestBody = await failedIngestRes.json();
    expect(failedIngestBody.success).toBe(false);
    expect(failedIngestBody.error).toContain('No resume PDF found');

    vi.spyOn(ingestModule, 'ingestResumePdf').mockResolvedValueOnce({
      success: true,
      count: 4,
      message: 'Replaced 4 chunks.',
    });
    const okIngestRes = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'x-api-key': 'super-secret-admin-key' },
    });
    expect(okIngestRes.status).toBe(200);
    const okIngestBody = await okIngestRes.json();
    expect(okIngestBody.success).toBe(true);
    expect(okIngestBody.count).toBe(4);
  });

  it('POST /api/chat/stream emits status, tokens, ui_action, done, and saves completed session', async () => {
    vi.spyOn(redisClient, 'eval').mockResolvedValue(1 as any);
    vi.spyOn(sessionStore, 'getConversationSession').mockResolvedValueOnce({
      messages: [],
      leadInfo: {},
      isVerified: false,
      updatedAt: Date.now(),
    });
    const saveSpy = vi.spyOn(sessionStore, 'saveConversationSession').mockResolvedValueOnce();

    vi.spyOn(agentGraph, 'streamEvents').mockImplementationOnce(async function* () {
      yield { event: 'on_chain_start', metadata: { langgraph_node: 'decision_router' } } as any;
      yield {
        event: 'on_chain_end',
        name: 'decision_router',
        metadata: { langgraph_node: 'decision_router' },
        data: { output: { intent: 'schedule_enquiry' } },
      } as any;
      yield {
        event: 'on_chain_end',
        name: GRAPH_RUN_NAME,
        data: {
          output: {
            intent: 'schedule_enquiry',
            leadInfo: { name: 'Alex', email: 'alex@example.com' },
            isVerified: false,
            uiAction: { type: 'otp_input', email: 'alex@example.com', length: 6 },
            messages: [new AIMessage('Code sent')],
          },
        },
      } as any;
    } as any);

    const res = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Schedule call', conversationId: 'sse-complete-1' }),
    });

    expect(res.status).toBe(200);
    const fullText = await res.text();
    expect(fullText).toContain('event: status');
    expect(fullText).toContain('event: token');
    expect(fullText).toContain('event: ui_action');
    expect(fullText).toContain('event: done');
    expect(fullText).toContain('"reply":"Code sent"');
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy.mock.calls[0][1][1]).toBeInstanceOf(AIMessage);
  });

  it('POST /api/chat/stream does not persist empty turn if client disconnects mid-stream', async () => {
    let resolveCancelObserved!: () => void;
    const cancelObserved = new Promise<void>((resolve) => {
      resolveCancelObserved = resolve;
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: any[]) => {
      if (args.join(' ').includes('Client disconnected mid-stream')) {
        resolveCancelObserved();
      }
    });

    vi.spyOn(redisClient, 'eval').mockResolvedValue(1 as any);
    vi.spyOn(sessionStore, 'getConversationSession').mockResolvedValueOnce({
      messages: [],
      leadInfo: {},
      isVerified: false,
      updatedAt: Date.now(),
    });
    const saveSpy = vi.spyOn(sessionStore, 'saveConversationSession').mockResolvedValue();

    let resolveHandlerPromise!: (p: Promise<unknown>) => void;
    const handlerPromiseReady = new Promise<Promise<unknown>>((resolve) => {
      resolveHandlerPromise = resolve;
    });
    const origWithLock = sessionStore.withConversationLock;
    vi.spyOn(sessionStore, 'withConversationLock').mockImplementationOnce((id, fn, opts) => {
      const p = origWithLock(id, fn, opts);
      resolveHandlerPromise(p);
      return p;
    });

    let releaseFinalGraphEvent!: () => void;
    const finalGraphEventGate = new Promise<void>((resolve) => {
      releaseFinalGraphEvent = resolve;
    });

    vi.spyOn(agentGraph, 'streamEvents').mockImplementationOnce(async function* () {
      yield { event: 'on_chain_start', metadata: { langgraph_node: 'decision_router' } } as any;
      await finalGraphEventGate;
      yield {
        event: 'on_chain_end',
        name: GRAPH_RUN_NAME,
        data: { output: { messages: [new AIMessage('Late reply')] } },
      } as any;
    } as any);

    const res = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: 'sse-abort-1' }),
    });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();

    // Wait explicitly until server observes client cancellation before releasing the graph event
    await cancelObserved;
    releaseFinalGraphEvent();
    const handlerPromise = await handlerPromiseReady;
    await handlerPromise;

    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('reports confirmed booking when lock lease expires before save, while failing non-booking stale saves', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(sessionStore, 'getConversationSession').mockResolvedValue({
      messages: [],
      leadInfo: {},
      isVerified: false,
      updatedAt: Date.now(),
    });
    vi.spyOn(redisClient, 'eval').mockImplementation(async (script: any) => {
      const s = String(script);
      if (s.includes("'NX'") && s.includes('incr')) return 1 as any;
      if (s.includes('-2')) return -1 as any; // Simulate lost lease right at session save
      if (s.includes('pexpire') || s.includes('del')) return 1 as any;
      return 1 as any;
    });

    vi.spyOn(agentGraph, 'invoke').mockResolvedValueOnce({
      intent: 'schedule_enquiry',
      confirmedEnquiryId: 'enq-stale-lease-1',
      messages: [new AIMessage('Your email has been successfully verified! Booking confirmed.')],
      leadInfo: { email: 'lease@example.com' },
      isVerified: false,
      uiAction: null,
    } as any);

    const bookingRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '123456', conversationId: 'conv-stale-booking-1' }),
    });
    expect(bookingRes.status).toBe(200);
    const bookingBody = await bookingRes.json();
    expect(bookingBody.reply).toContain('Booking confirmed');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Session save rejected after booking confirmation due to stale lock')
    );

    vi.spyOn(agentGraph, 'invoke').mockResolvedValueOnce({
      intent: 'greeting',
      confirmedEnquiryId: null,
      messages: [new AIMessage('Hello!')],
      leadInfo: {},
      isVerified: false,
      uiAction: null,
    } as any);

    const nonBookingRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', conversationId: 'conv-stale-nonbooking-1' }),
    });
    expect(nonBookingRes.status).toBe(500);
  });
});
