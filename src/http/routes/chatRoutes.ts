import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { agentGraph, GRAPH_RUN_NAME } from '../../agent/graph.js';
import { extractConversationalReply } from '../../agent/utils/messageUtils.js';
import { consumeRedisRateLimit } from '../../services/redisClient.js';
import { createNodeLogger, formatErrorDetails } from '../../utils/nodeLogger.js';
import {
  getConversationSession,
  logOrRethrowStaleSessionError,
  saveConversationSession,
  withConversationLock,
} from '../sessionStore.js';
import { handleSseChatStream } from '../sseChatHandler.js';

const CONVERSATION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_MESSAGE_LENGTH = 4000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;

async function checkChatRateLimit(req: Request, res: Response): Promise<boolean> {
  const clientIp = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
  try {
    const allowed = await consumeRedisRateLimit(
      `rate_limit:chat:${clientIp}`,
      RATE_LIMIT_MAX_REQUESTS,
      RATE_LIMIT_WINDOW_MS
    );
    if (!allowed) {
      res.status(429).json({ error: 'Too many requests. Please slow down and try again shortly.' });
      return false;
    }
    return true;
  } catch (err) {
    createNodeLogger('Server:RateLimit').warn('Redis rate-limit check failed', {
      error: formatErrorDetails(err),
    });
    res.status(503).json({ error: 'Chat service temporarily unavailable. Please try again shortly.' });
    return false;
  }
}

function validateChatMessage(raw: unknown, fieldLabel = 'Message string'): string | null {
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return `${fieldLabel} is required.`;
  }
  if (raw.length > MAX_MESSAGE_LENGTH) {
    return `Message must not exceed ${MAX_MESSAGE_LENGTH} characters.`;
  }
  return null;
}

function validateConversationId(
  raw: unknown
): { valid: true; value: string } | { valid: false; error: string } {
  if (raw === undefined) {
    return { valid: true, value: uuidv4() };
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return { valid: false, error: 'conversationId must be a non-empty string.' };
  }
  const trimmed = raw.trim();
  if (!CONVERSATION_ID_PATTERN.test(trimmed)) {
    return {
      valid: false,
      error: 'conversationId must be 1-128 alphanumeric, underscore, or hyphen characters.',
    };
  }
  return { valid: true, value: trimmed };
}

export function createChatRouter(): Router {
  const router = Router();

  router.post('/api/chat/stream', async (req: Request, res: Response): Promise<void> => {
    if (!(await checkChatRateLimit(req, res))) return;
    const { message } = req.body ?? {};
    const msgError = validateChatMessage(message);
    if (msgError) {
      res.status(400).json({ error: msgError });
      return;
    }

    const convResult = validateConversationId(req.body?.conversationId);
    if (!convResult.valid) {
      res.status(400).json({ error: convResult.error });
      return;
    }

    await handleSseChatStream(req, res, message, convResult.value);
  });

  router.get('/api/chat/stream', async (req: Request, res: Response): Promise<void> => {
    if (!(await checkChatRateLimit(req, res))) return;
    const message = req.query.message as string;
    const msgError = validateChatMessage(message, 'Query parameter "message"');
    if (msgError) {
      res.status(400).json({ error: msgError });
      return;
    }

    const convResult = validateConversationId(req.query.conversationId);
    if (!convResult.valid) {
      res.status(400).json({ error: convResult.error });
      return;
    }

    await handleSseChatStream(req, res, message, convResult.value);
  });

  router.post('/api/chat', async (req: Request, res: Response): Promise<void> => {
    let log: ReturnType<typeof createNodeLogger> | undefined;
    try {
      if (!(await checkChatRateLimit(req, res))) return;
      const { message } = req.body ?? {};

      const msgError = validateChatMessage(message);
      if (msgError) {
        res.status(400).json({ error: msgError });
        return;
      }

      const convResult = validateConversationId(req.body?.conversationId);
      if (!convResult.valid) {
        res.status(400).json({ error: convResult.error });
        return;
      }
      const conversationId = convResult.value;

      if (req.headers.accept?.includes('text/event-stream')) {
        await handleSseChatStream(req, res, message, conversationId);
        return;
      }

      log = createNodeLogger('Server:Chat', conversationId);

      const responsePayload = await withConversationLock(conversationId, async () => {
        const session = await getConversationSession(conversationId);
        log!.start({ messageLen: message.length, historyCount: session.messages.length });

        const userMessage = new HumanMessage(message);
        const updatedHistory = [...session.messages, userMessage];

        const finalState = await agentGraph.invoke(
          {
            messages: updatedHistory,
            leadInfo: session.leadInfo,
            isVerified: session.isVerified,
          },
          {
            runName: GRAPH_RUN_NAME,
            configurable: { thread_id: conversationId },
            metadata: { conversationId, session_id: conversationId },
          }
        );

        const lastAiMsg = finalState.messages[finalState.messages.length - 1];
        const replyText = extractConversationalReply(lastAiMsg.content);

        const mergedLeadInfo = { ...session.leadInfo, ...(finalState.leadInfo || {}) };
        const finalIsVerified = Boolean(finalState.isVerified ?? session.isVerified);
        try {
          await saveConversationSession(
            conversationId,
            [...updatedHistory, new AIMessage(replyText)],
            mergedLeadInfo,
            finalIsVerified
          );
        } catch (saveErr) {
          logOrRethrowStaleSessionError(saveErr, conversationId, finalState.confirmedEnquiryId);
        }

        const uiAction = finalState.uiAction || null;
        const retrievedCount = finalState.retrievedDocs?.length || 0;
        log!.done({ intent: finalState.intent, retrievedCount, replyLen: replyText.length });

        return {
          reply: replyText,
          conversationId,
          intent: finalState.intent,
          leadInfo: mergedLeadInfo,
          uiAction,
          retrievedCount,
        };
      });

      res.json(responsePayload);
    } catch (error: any) {
      if (log) {
        log.fail(error);
      } else {
        console.error('[API Chat Error]', error);
      }
      res.status(500).json({
        error: 'An error occurred while processing your request.',
        ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {}),
      });
    }
  });

  return router;
}
