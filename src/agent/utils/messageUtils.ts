import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { isRunnableConfigLike } from 'langsmith/run_trees';

/**
 * Converts a LangChain message content value into a plain string.
 */
export function contentToString(content: unknown): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

/**
 * Safely parses JSON tool output strings, returning an error object when invalid JSON is returned.
 */
export function parseToolOutput(res: unknown): Record<string, any> {
  const str =
    typeof res === 'string'
      ? res
      : typeof (res as any)?.content === 'string'
      ? ((res as any).content as string)
      : JSON.stringify(res);

  try {
    const parsed = JSON.parse(str);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Tool output JSON must be a plain object.');
    }
    return parsed;
  } catch {
    return { status: 'error', message: str };
  }
}

/**
 * Extracts the plain-text content of the most recent user (HumanMessage) turn.
 */
export function getLastUserMessage(messages: BaseMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] instanceof HumanMessage || messages[i]._getType() === 'human') {
      return contentToString(messages[i].content);
    }
  }
  return '';
}

/**
 * Extracts the plain-text content of the most recent assistant (AIMessage) turn.
 */
export function getLastAssistantMessage(messages: BaseMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] instanceof AIMessage || messages[i]._getType() === 'ai') {
      return contentToString(messages[i].content);
    }
  }
  return '';
}

const MAX_DECISION_PREV_CHARS = 240;

/**
 * Returns true if the active UI action or previous assistant reply is prompting the visitor for a 6-digit OTP.
 */
export function isAwaitingOtpPrompt(
  lastAssistantText: string,
  uiAction?: Record<string, any> | null
): boolean {
  return (
    uiAction?.type === 'otp_input' ||
    /verification\s+code|verification\s+failed|invalid\s+code|\botp\b|6-digit\s+code/i.test(
      lastAssistantText
    )
  );
}

/**
 * Builds contextual input for the decision router by including a short slice of the immediately
 * preceding assistant prompt when available, avoiding redundant prompt tokens from long replies.
 */
export function buildDecisionInput(messages: BaseMessage[], lastUserMessage: string): string {
  let lastHumanIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] instanceof HumanMessage || messages[i]._getType() === 'human') {
      lastHumanIdx = i;
      break;
    }
  }

  for (let i = lastHumanIdx >= 0 ? lastHumanIdx - 1 : messages.length - 1; i >= 0; i--) {
    if (messages[i] instanceof AIMessage || messages[i]._getType() === 'ai') {
      const prevContent = contentToString(messages[i].content).trim();
      if (prevContent) {
        const compactPrev =
          prevContent.length > MAX_DECISION_PREV_CHARS
            ? `${prevContent.slice(0, MAX_DECISION_PREV_CHARS)}...`
            : prevContent;
        return `Previous assistant message: "${compactPrev}"\nLatest user message: "${lastUserMessage}"`;
      }
      break;
    }
  }

  return lastUserMessage;
}

/**
 * Unwraps structured `{ reply }` or `{ message }` JSON strings into plain conversational text.
 */
export function extractConversationalReply(content: unknown): string {
  let text = contentToString(content);

  try {
    const parsed = JSON.parse(text.trim());
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.reply === 'string') text = parsed.reply;
      else if (typeof parsed.message === 'string') text = parsed.message;
    }
  } catch {
    // Plain conversational text already
  }

  return text;
}

/**
 * Invokes a LangSmith traceable wrapper while preserving parent-child LangGraph nesting
 * whenever RunnableConfig carries an active LangChainTracer callback manager.
 */
export function invokeTraceable<Args extends any[], Res>(
  tracedFn: (...args: any[]) => Promise<Res>,
  runConfig: RunnableConfig | undefined,
  ...args: Args
): Promise<Res> {
  return isRunnableConfigLike(runConfig as any)
    ? tracedFn(runConfig as any, ...args)
    : tracedFn(...args);
}
