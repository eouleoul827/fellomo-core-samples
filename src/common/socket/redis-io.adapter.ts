// src/common/socket/redis-io.adapter.ts
//
// NestJS WebSocket adapter — Socket.IO Redis Adapter 활성.
//
// 배경:
//   다중 인스턴스(PM2 cluster 등) 환경에서 각 인스턴스의 server.to(room).emit() 이
//   local 만 broadcast 하면 서로 다른 인스턴스에 연결된 사용자에게 채팅·제재 이벤트가
//   조용히 누락된다. NestJS IoAdapter 를 확장해 main.ts useWebSocketAdapter 에 등록한다.
//
// 동작:
//   bootstrap 단계에서 connectToRedis() → pub/sub 클라이언트 분리 init → adapter
//   constructor 준비. createIOServer 호출 시 server.adapter(...) 적용.
//   REDIS_URL 미설정 시 단일 인스턴스 모드로 동작한다.

import { IoAdapter } from '@nestjs/platform-socket.io';
import { ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { Logger } from '@nestjs/common';
import { requestRedisOptions } from '../redis/request-redis-options';

export class RedisIoAdapter extends IoAdapter {
  private readonly log = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;

  async connectToRedis(): Promise<void> {
    const url = process.env.REDIS_URL;
    if (!url) {
      this.log.warn('REDIS_URL 미설정 — Socket.IO Redis Adapter 비활성 (단일 인스턴스 가정)');
      return;
    }
    this.pubClient = new Redis(url, { ...requestRedisOptions(), lazyConnect: true });
    // subClient 는 @socket.io/redis-adapter 의 순수 구독 전용 커넥션.
    // ioredis 기본 enableReadyCheck:true 는 (재)연결마다 INFO 를 날리는데,
    // 재연결 시 자동 재구독으로 커넥션이 이미 subscriber 모드면 그 INFO 가
    // "Connection in subscriber mode, only subscriber commands may be used" 로
    // 튄다. 구독 전용이라 레디 체크 자체가 불필요 → subClient 에서만 비활성해 stray INFO 제거.
    this.subClient = new Redis(url, { ...requestRedisOptions(), lazyConnect: true, enableReadyCheck: false });
    this.pubClient.on('error', e => this.log.error(`Redis pubClient: ${e.message}`));
    this.subClient.on('error', e => this.log.error(`Redis subClient: ${e.message}`));
    try {
      await Promise.all([this.pubClient.connect(), this.subClient.connect()]);
    } catch (error) {
      this.pubClient.disconnect();
      this.subClient.disconnect();
      throw error;
    }
    this.adapterConstructor = createAdapter(this.pubClient, this.subClient);
    this.log.log('Socket.IO Redis Adapter 준비됨 — cluster cross-instance broadcast 지원');
  }

  async dispose(): Promise<void> {
    this.pubClient?.disconnect();
    this.subClient?.disconnect();
    await super.dispose();
  }

  createIOServer(port: number, options?: ServerOptions): any {
    // WebSocket egress 비용 최적화 + 모바일 전환 대응 + DoS 방어.
    // - perMessageDeflate: threshold 1024 → 256 으로 낮춰 짧은 채팅 메시지도 압축.
    // - pingInterval 30s / pingTimeout 60s: 모바일 백그라운드·네트워크 전환 유예.
    // - maxHttpBufferSize 1MB: 비정상 대용량 메시지 차단.
    const enhanced: Partial<ServerOptions> = {
      ...options,
      perMessageDeflate: {
        threshold: 256,
        zlibDeflateOptions: { level: 6 },
      },
      pingInterval: 30_000,
      pingTimeout: 60_000,
      maxHttpBufferSize: 1_000_000,
    };

    const server = super.createIOServer(port, enhanced as ServerOptions);
    if (this.adapterConstructor) {
      server.adapter(this.adapterConstructor);
    }
    return server;
  }
}
