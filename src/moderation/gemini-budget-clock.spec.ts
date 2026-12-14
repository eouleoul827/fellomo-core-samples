import type Redis from 'ioredis';

const ENV = ['NODE_ENV', 'GEMINI_CALLS_ENABLED', 'GEMINI_GLOBAL_RPM', 'GEMINI_DAILY_CALL_LIMIT', 'GEMINI_MAX_CONCURRENCY', 'GEMINI_CAPACITY_MODE'];
const original = Object.fromEntries(ENV.map(key => [key, process.env[key]]));
const REDIS_NOW = Date.UTC(2026, 11, 2, 3, 22, 0, 2);
let budget: typeof import('./gemini-budget');

beforeAll(() => {
  Object.assign(process.env, { NODE_ENV: 'test', GEMINI_CALLS_ENABLED: 'true', GEMINI_GLOBAL_RPM: '1000',
    GEMINI_DAILY_CALL_LIMIT: '10', GEMINI_MAX_CONCURRENCY: '8', GEMINI_CAPACITY_MODE: 'off' });
  jest.isolateModules(() => { budget = require('./gemini-budget'); });
});

afterAll(() => {
  for (const key of ENV) {
    const value = original[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fakeRedis(replies: number[]) {
  const reservations: unknown[][] = [];
  let clockReads = 0;
  const redis = {
    eval: async (script: string, ...args: unknown[]) => {
      if (script !== budget.RESERVE_GEMINI_CALL) return 1;
      reservations.push(args);
      return replies[reservations.length - 1] ?? 1;
    },
    time: async () => {
      clockReads += 1;
      return [String(Math.floor(REDIS_NOW / 1000)), String((REDIS_NOW % 1000) * 1000)];
    },
  };
  return { redis: redis as unknown as Redis, reservations, clockReads: () => clockReads };
}

const clockOf = (args: unknown[]) => ({ minuteKey: args[1], dayKey: args[2], at: args[8], minute: args[13], day: args[14] });

describe('a reservation that reaches Redis in another minute than the app clock read is retried once on the Redis clock', () => {
  it('the retry names its minute and day keys and arguments from the Redis clock, and the call is admitted', async () => {
    const fake = fakeRedis([-2, 1]);
    const permit = await budget.reserveGeminiCall(fake.redis, 0);
    expect(fake.reservations).toHaveLength(2);
    expect(fake.clockReads()).toBe(1);
    expect(clockOf(fake.reservations[1])).toEqual({
      minuteKey: `gemini:budget:minute:${Math.floor(REDIS_NOW / 60000)}`, dayKey: 'gemini:budget:day:2026-12-02',
      at: REDIS_NOW, minute: Math.floor(REDIS_NOW / 60000), day: Math.floor(REDIS_NOW / 86400000),
    });
    await permit();
  });

  it('a second mismatch on the Redis clock still refuses the call', async () => {
    const fake = fakeRedis([-2, -2]);
    await expect(budget.reserveGeminiCall(fake.redis, 0)).rejects.toThrow('AI budget clock mismatch');
    expect(fake.reservations).toHaveLength(2);
    expect(fake.clockReads()).toBe(1);
  });

  it('a reservation that matches the Redis clock costs one round trip and no clock read, with keys and arguments from one reading', async () => {
    const fake = fakeRedis([1]);
    const permit = await budget.reserveGeminiCall(fake.redis, 0);
    expect(fake.reservations).toHaveLength(1);
    expect(fake.clockReads()).toBe(0);
    const first = clockOf(fake.reservations[0]);
    const at = Number(first.at);
    expect(first).toEqual({
      minuteKey: `gemini:budget:minute:${Math.floor(at / 60000)}`, dayKey: `gemini:budget:day:${new Date(at).toISOString().slice(0, 10)}`,
      at, minute: Math.floor(at / 60000), day: Math.floor(at / 86400000),
    });
    await permit();
  });
});
