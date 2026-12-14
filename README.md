# Fellomo — Core Backend Samples

한국 대학 외국인 유학생용 7개 언어 자동번역 커뮤니티 **Fellomo (펠로모)**의 백엔드 핵심 모듈 발췌 저장소입니다.  
전체 서비스 저장소는 2027년 2월 공개 출시 전 보안·운영 설정 보호를 위해 비공개로 유지하고 있으며, 포트폴리오([eouleoul827.github.io](https://eouleoul827.github.io/#fellomo))에서 설명한 순수 기술 모듈과 단위 테스트만 독립 실행되도록 발췌했습니다.

> **참고**: 운영 시크릿, 모더레이션 금칙어 목록, 인프라 설정, 앱 전체 소스는 포함되어 있지 않습니다.

---

## 발췌 모듈 구성

| 영역 | 파일 | 핵심 설계 포인트 |
| --- | --- | --- |
| **실시간 채팅 어댑터** | [`src/common/socket/redis-io.adapter.ts`](src/common/socket/redis-io.adapter.ts) | `@socket.io/redis-adapter` pub/sub 분리, `subClient`만 `enableReadyCheck: false`로 재연결 `INFO` 충돌 방지, `perMessageDeflate(256B)` · `1MB` 버퍼 상한 |
| **7개 언어 출력 가드** | [`src/translation/output-language-guard.ts`](src/translation/output-language-guard.ts) | 경량 LLM의 엉뚱한 언어 출력을 검출하는 3층위 가드(필수 스크립트 · CJK 이물질 비율 · 라틴 언어 판정), 밀도 가중 길이(`DENSE_WEIGHT=3`), 우즈베크어 오출력 검출 |
| **BigInt 금액 무결성** | [`src/translation/translation-money-integrity.ts`](src/translation/translation-money-integrity.ts) | 베트남 동(`triệu/nghìn/tỷ đồng`, VND) 금액을 `BigInt` 정수 연산으로 변환·검증해 부동소수점 오차와 오역 방지, 동음이의어·코드/URL 제외 |
| **Refresh Token Family Lua** | [`src/auth/refresh-family.ts`](src/auth/refresh-family.ts) | `KEYS` 블로킹 대신 `rtIndex:{uid}` Set 인덱스, Lua 쓰기 전 키 타입·JSON·만료 시각 전체 검증, 모바일 네트워크 재전송 5분 유예(`REFRESH_REPLAY_SECONDS=300`) |
| **LLM 예산 · 킬스위치 Lua** | [`src/moderation/gemini-budget.ts`](src/moderation/gemini-budget.ts) | Redis `TIME` 기반 UTC 분/일 검증, RPM·일 한도·동시성 슬롯·중요 심사 30% 예약 풀(`GEMINI_DAILY_REVIEW_RESERVE_PERCENT`)·긴급 킬스위치 원자 제어 |

---

## 로컬 실행 및 검증

외부 DB·Redis·API 키 없이 바로 타입 체크와 단위 테스트를 실행할 수 있습니다.

```bash
npm ci
npm run typecheck
npm test
```

## 포트폴리오
- 웹 포트폴리오: [eouleoul827.github.io](https://eouleoul827.github.io)
- GitHub 프로필: [github.com/eouleoul827](https://github.com/eouleoul827)
