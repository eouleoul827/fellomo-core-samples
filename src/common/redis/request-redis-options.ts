import type { RedisOptions } from 'ioredis';

// Request/pubsub clients only. BullMQ owns its blocking connections separately.
export function requestRedisOptions(): RedisOptions {
  return {
    connectTimeout: 5000,
    commandTimeout: 2000,
    // Drop a silent TCP connection too, so timed-out commands cannot accumulate.
    socketTimeout: 5000,
    maxRetriesPerRequest: 1,
    autoResendUnfulfilledCommands: false,
  };
}
