import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

/**
 * Loads environment variables from ENV_FILE (when provided), `.env.production` in production,
 * or `.env` in development/test, without letting dev `.env` leak into production runs.
 */
export function loadEnvironmentConfig(
  env: Record<string, string | undefined> = process.env
): string {
  const existingNodeEnv = env.NODE_ENV;
  const explicitEnvFile = (env.ENV_FILE || '').trim();
  const targetFile = explicitEnvFile || (existingNodeEnv === 'production' ? '.env.production' : '.env');
  const resolvedPath = path.resolve(process.cwd(), targetFile);

  if (fs.existsSync(resolvedPath)) {
    dotenv.config({
      path: resolvedPath,
      processEnv: env as Record<string, string>,
    });
  } else if (explicitEnvFile && existingNodeEnv !== 'test') {
    console.warn(
      `[Config] Env file '${explicitEnvFile}' not found; relying on process environment variables.`
    );
  }

  // Preserve NODE_ENV if it was already set (e.g., 'test' by Vitest or 'production' by start:prod)
  if (existingNodeEnv) {
    env.NODE_ENV = existingNodeEnv;
  }

  return targetFile;
}

loadEnvironmentConfig(process.env);

/**
 * Normalizes LANGSMITH_* and LANGCHAIN_* environment variables so LangChain/LangGraph
 * and the LangSmith SDK share the same API key, tracing flag, project, and endpoint.
 */
export function configureLangSmithEnv(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.LANGSMITH_API_KEY || env.LANGCHAIN_API_KEY || '';
  const tracing =
    env.LANGSMITH_TRACING ||
    env.LANGSMITH_TRACING_V2 ||
    env.LANGCHAIN_TRACING_V2 ||
    (apiKey ? 'true' : 'false');
  const agentProject =
    env.LANGSMITH_AGENT_ID && env.LANGSMITH_AGENT_ENVIRONMENT
      ? `${env.LANGSMITH_AGENT_ID}-${env.LANGSMITH_AGENT_ENVIRONMENT}`
      : undefined;
  const explicitProject = env.LANGSMITH_PROJECT || env.LANGCHAIN_PROJECT;
  const project = explicitProject || agentProject || 'ai-portfolio-agent';
  const endpoint =
    env.LANGSMITH_ENDPOINT || env.LANGCHAIN_ENDPOINT || 'https://api.smith.langchain.com';

  if (apiKey) {
    env.LANGCHAIN_API_KEY = env.LANGCHAIN_API_KEY || apiKey;
    env.LANGCHAIN_TRACING_V2 = env.LANGCHAIN_TRACING_V2 || tracing;
    env.LANGCHAIN_ENDPOINT = env.LANGCHAIN_ENDPOINT || endpoint;

    env.LANGSMITH_API_KEY = env.LANGSMITH_API_KEY || apiKey;
    env.LANGSMITH_TRACING = env.LANGSMITH_TRACING || tracing;
    env.LANGSMITH_ENDPOINT = env.LANGSMITH_ENDPOINT || endpoint;

    // Agent Builder addressing (LANGSMITH_AGENT_ID + LANGSMITH_AGENT_ENVIRONMENT) conflicts
    // with LANGSMITH_PROJECT / LANGCHAIN_PROJECT in the LangSmith SDK; only normalize project
    // env vars when Agent Builder addressing is absent or a project was explicitly configured.
    if (!agentProject || explicitProject) {
      env.LANGCHAIN_PROJECT = env.LANGCHAIN_PROJECT || project;
      env.LANGSMITH_PROJECT = env.LANGSMITH_PROJECT || project;
    }
  }

  return { tracingV2: tracing, apiKey, project, endpoint };
}

const langsmithConfig = configureLangSmithEnv(process.env);

// Resolve provider selection once, preserving precedence and defaults
const resolvedProvider =
  process.env.LLM_PROVIDER ||
  (process.env.GEMINI_API_KEY
    ? 'gemini'
    : process.env.GROQ_API_KEY
    ? 'groq'
    : process.env.NVIDIA_API_KEY
    ? 'nvidia'
    : 'openrouter');

const providerConfigs: Record<string, { apiKey: string; model: string; baseUrl: string }> = {
  gemini: {
    apiKey: process.env.GEMINI_API_KEY || '',
    model: process.env.GEMINI_MODEL || 'gemini-flash-latest',
    baseUrl: process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/',
  },
  groq: {
    apiKey: process.env.GROQ_API_KEY || '',
    model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    baseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
  },
  nvidia: {
    apiKey: process.env.NVIDIA_API_KEY || '',
    model: process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b',
    baseUrl: process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1',
  },
  openrouter: {
    apiKey: process.env.OPENROUTER_API_KEY || '',
    model: process.env.OPENROUTER_MODEL || 'openrouter/free',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
};

const activeLlmConfig = providerConfigs[resolvedProvider] || providerConfigs.openrouter;

export function resolveOtpSecret(env: Record<string, string | undefined> = process.env): string {
  const raw = (env.OTP_SECRET || '').trim();
  const isPlaceholder =
    raw.startsWith('replace_with_') || raw.startsWith('your_') || raw.length < 16;

  if (raw && (env.NODE_ENV !== 'production' || !isPlaceholder)) {
    return raw;
  }
  if (env.NODE_ENV === 'production') {
    throw new Error(
      'FATAL: OTP_SECRET must be set to a strong non-placeholder secret (at least 16 characters) in production.'
    );
  }
  if (env.NODE_ENV !== 'test') {
    console.warn(
      '[Security] OTP_SECRET is not set; using an ephemeral startup secret. Set OTP_SECRET in .env before deploying or running standalone workers.'
    );
  }
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Returns true only when DISABLE_WORKER is explicitly enabled ('true' or '1'),
 * so DISABLE_WORKER=false in .env.production keeps embedded workers enabled.
 */
export function isWorkerDisabled(value: string | undefined = process.env.DISABLE_WORKER): boolean {
  const normalized = (value || '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

export const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  trustProxy:
    process.env.TRUST_PROXY === 'true'
      ? 1
      : /^\d+$/.test(process.env.TRUST_PROXY || '')
      ? parseInt(process.env.TRUST_PROXY!, 10)
      : false,

  llm: {
    provider: resolvedProvider,
    apiKey: activeLlmConfig.apiKey,
    model: activeLlmConfig.model,
    baseUrl: activeLlmConfig.baseUrl,
  },

  gemini: providerConfigs.gemini,

  openrouter: {
    apiKey: process.env.OPENROUTER_API_KEY || '',
    model: process.env.OPENROUTER_MODEL || 'openrouter/free',
    siteUrl: process.env.OPENROUTER_SITE_URL || 'http://localhost:3000',
    appName: process.env.OPENROUTER_APP_NAME || 'PortfolioAIAgent',
    baseUrl: 'https://openrouter.ai/api/v1',
  },

  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD || undefined,
    url: process.env.REDIS_URL || undefined,
  },

  smtp: {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || '"Portfolio AI Agent" <noreply@example.com>',
  },

  hostEmail: process.env.HOST_EMAIL || 'vyshnav@example.com',
  otpSecret: resolveOtpSecret(),

  langsmith: langsmithConfig,

  cors: {
    origin: process.env.CORS_ORIGIN || '*',
  },

  postgres: {
    url: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/portfolio_db',
    dimension: parseInt(process.env.PGVECTOR_DIMENSION || '768', 10),
    ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
  },

  models: {
    decision: process.env.GEMINI_DECISION_MODEL || 'gemini-decision-1',
    greeting: process.env.GEMINI_GREETING_MODEL || 'gemini-flash-lite-latest',
    big: process.env.GEMINI_BIG_MODEL || 'gemini-3.5-flash-lite',
    embedding: process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-2',
  },
};
