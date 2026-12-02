import { Redis, type RedisOptions } from 'ioredis';
import { config } from '../config/index.js';

function testAwareRetryStrategy(times: number): number | null {
  if (process.env.NODE_ENV === 'test') {
    return null; // Do not reconnect in test mode
  }
  return Math.min(times * 1000, 5000);
}

const redisOptions: RedisOptions = {
  host: config.redis.host,
  port: config.redis.port,
  password: config.redis.password,
  maxRetriesPerRequest: null, // Required by BullMQ
  enableReadyCheck: false,
  lazyConnect: true,
  retryStrategy: testAwareRetryStrategy,
};

export function createRedisConnection(): Redis {
  if (config.redis.url) {
    return new Redis(config.redis.url, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      lazyConnect: true,
      retryStrategy: testAwareRetryStrategy,
    });
  }
  return new Redis(redisOptions);
}

// Default singleton client for OTP and state caching
export const redisClient = createRedisConnection();

redisClient.on('error', (err: any) => {
  if (process.env.NODE_ENV !== 'test') {
    console.warn(`[Redis Notice] Connection warning: ${err.message}`);
  }
});

redisClient.on('connect', () => {
  console.log('[Redis] Connected successfully.');
});

export const REDIS_KEY_PREFIX = 'PORTFOLIO_AGENT';

/**
 * Namespaces an application Redis key under the shared PORTFOLIO_AGENT prefix.
 */
export function redisKey(key: string): string {
  const prefix = `${REDIS_KEY_PREFIX}:`;
  return key.startsWith(prefix) ? key : `${prefix}${key}`;
}

const RATE_LIMIT_LUA = `
  local count = redis.call('incr', KEYS[1])
  if count == 1 then
    redis.call('pexpire', KEYS[1], tonumber(ARGV[1]))
  end
  return count
`;

/**
 * Atomically increments a Redis fixed-window counter and returns true if within maxRequests.
 */
export async function consumeRedisRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<boolean> {
  if (redisClient.status === 'end') {
    throw new Error('Redis client is closed.');
  }
  const count = Number(await redisClient.eval(RATE_LIMIT_LUA, 1, redisKey(key), String(windowMs)));
  return count <= maxRequests;
}
