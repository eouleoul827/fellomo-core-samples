import { RedisIoAdapter } from './redis-io.adapter';

const mockRedisCalls: Array<{ url: string; options: Record<string, unknown> }> = [];
const mockConnect = jest.fn().mockResolvedValue(undefined);
const mockDisconnect = jest.fn();
const mockOn = jest.fn();

jest.mock('ioredis', () => ({
  Redis: jest.fn().mockImplementation((url: string, options: Record<string, unknown>) => {
    mockRedisCalls.push({ url, options });
    return { connect: mockConnect, disconnect: mockDisconnect, on: mockOn };
  }),
}));

jest.mock('@socket.io/redis-adapter', () => ({
  createAdapter: jest.fn(() => jest.fn()),
}));

describe('RedisIoAdapter', () => {
  const originalUrl = process.env.REDIS_URL;

  beforeEach(() => {
    mockRedisCalls.length = 0;
    mockConnect.mockClear();
    mockDisconnect.mockClear();
    mockOn.mockClear();
  });

  afterAll(() => {
    if (originalUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalUrl;
  });

  it('disables enableReadyCheck only on subClient while keeping pubClient ready-check active', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    const adapter = new RedisIoAdapter();
    await adapter.connectToRedis();

    expect(mockRedisCalls).toHaveLength(2);
    expect(mockRedisCalls[0].options.lazyConnect).toBe(true);
    expect(mockRedisCalls[0].options.enableReadyCheck).toBeUndefined();
    expect(mockRedisCalls[1].options.lazyConnect).toBe(true);
    expect(mockRedisCalls[1].options.enableReadyCheck).toBe(false);
    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it('skips Redis adapter creation gracefully when REDIS_URL is unset', async () => {
    delete process.env.REDIS_URL;
    const adapter = new RedisIoAdapter();
    await adapter.connectToRedis();
    expect(mockRedisCalls).toHaveLength(0);
  });

  it('disconnects both clients if connect fails', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    mockConnect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const adapter = new RedisIoAdapter();
    await expect(adapter.connectToRedis()).rejects.toThrow('ECONNREFUSED');
    expect(mockDisconnect).toHaveBeenCalledTimes(2);
  });

  it('applies compression, heartbeat grace, and 1MB buffer cap to createIOServer', () => {
    const adapter = new RedisIoAdapter();
    let capturedOptions: Record<string, unknown> | undefined;
    const fakeServer = { adapter: jest.fn() };
    jest.spyOn(Object.getPrototypeOf(RedisIoAdapter.prototype), 'createIOServer').mockImplementation(
      (_port: unknown, opts: unknown) => {
        capturedOptions = opts as Record<string, unknown>;
        return fakeServer;
      },
    );

    adapter.createIOServer(3000);
    expect(capturedOptions).toMatchObject({
      perMessageDeflate: { threshold: 256, zlibDeflateOptions: { level: 6 } },
      pingInterval: 30_000,
      pingTimeout: 60_000,
      maxHttpBufferSize: 1_000_000,
    });
  });
});
