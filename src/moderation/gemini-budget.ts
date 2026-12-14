import { randomUUID } from 'crypto';
import { performance } from 'node:perf_hooks';
import type Redis from 'ioredis';
import { COMMIT_GEMINI_CAPACITY_LUA, GEMINI_CAPACITY_CLASS_KEY, GEMINI_CAPACITY_LUA,
  GEMINI_CAPACITY_SCOPE_PREFIX, GeminiAdmissionDescriptor, GeminiCapacityExceeded,
  GeminiCapacityPlan, planGeminiCapacity, recordGeminiCapacityDecision } from './gemini-capacity';
import { GEMINI_MODEL_LEDGER_V2_PREFIX, READ_GEMINI_MODEL_LEDGER_V2_LUA } from './gemini-model-ledger';
import { CHECK_TRANSLATION_WORK_BUDGET_LUA, COMMIT_TRANSLATION_WORK_BUDGET_LUA,
  getTranslationWorkBudgetConfig, planTranslationWorkBudget, TranslationWorkBudgetExceeded } from './translation-work-budget';

/** Malformed deployment configuration stops startup instead of enabling spending. */
export function geminiIntegerSetting(key: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min || Number(raw) > max)
    throw new Error(`Invalid ${key}: expected an integer between ${min} and ${max}`);
  return Number(raw);
}
export function geminiBooleanSetting(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`Invalid ${key}: expected true/false or 1/0`);
}
export const GEMINI_CALLS_ENABLED = geminiBooleanSetting('GEMINI_CALLS_ENABLED', true);
export const GEMINI_BUDGET = Object.freeze({
  rpm: geminiIntegerSetting('GEMINI_GLOBAL_RPM', 120),
  daily: geminiIntegerSetting('GEMINI_DAILY_CALL_LIMIT', 10000),
  concurrent: geminiIntegerSetting('GEMINI_MAX_CONCURRENCY', 8),
});
export const GEMINI_DAILY_REVIEW_RESERVE_PERCENT = geminiIntegerSetting('GEMINI_DAILY_REVIEW_RESERVE_PERCENT', 30, 0, 90);
export function geminiDailyCallLimit(admission?: Pick<GeminiAdmissionDescriptor, 'taskClass'>): number {
  if (admission?.taskClass === 'critical') return GEMINI_BUDGET.daily;
  return GEMINI_BUDGET.daily - Math.floor(GEMINI_BUDGET.daily * GEMINI_DAILY_REVIEW_RESERVE_PERCENT / 100);
}
/** Opt-in admission quarantine, not proof of remote execution termination. */
export const GEMINI_UNKNOWN_EXPOSURE_HOLD_MS = geminiIntegerSetting('GEMINI_UNKNOWN_EXPOSURE_HOLD_MS', 0, 0, 120000);
/** Presence stops new calls across tasks. Delete the key to resume; active calls are not cancelled. */
export const GEMINI_KILL_SWITCH_KEY = 'gemini:budget:disabled';
export function geminiCallsEnabled(): boolean {
  return GEMINI_CALLS_ENABLED && Object.values(GEMINI_BUDGET).every(value => value > 0);
}
// Counts are never refunded: a failed/unknown provider request may still be billed.
// Redis time validates the fixed UTC minute/day supplied in the key names.
export const RESERVE_GEMINI_CALL = `
local clock = redis.call('TIME')
local now = tonumber(clock[1])*1000 + math.floor(tonumber(clock[2])/1000)
if math.floor(now/60000) ~= tonumber(ARGV[6]) or math.floor(now/86400000) ~= tonumber(ARGV[7]) then return -2 end
if redis.call('EXISTS', KEYS[4]) == 1 then return -1 end
local expired=redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
-- Classification is optional shadow state. Do not issue HDEL against a corrupt
-- key outside the guarded capacity evaluation below. Enforce still rejects its
-- invalid type there, before consuming any new call counters.
if KEYS[5] and redis.call('TYPE',KEYS[5]).ok=='hash' then
  for _,id in ipairs(expired) do redis.call('HDEL',KEYS[5],id) end
end
local minuteCount=tonumber(redis.call('GET', KEYS[1]) or '0')
local dayCount=tonumber(redis.call('GET', KEYS[2]) or '0')
if not minuteCount or not dayCount or minuteCount<0 or dayCount<0 or minuteCount%1~=0 or dayCount%1~=0 then return redis.error_reply('Invalid Gemini budget counter') end
if minuteCount >= tonumber(ARGV[3]) then return 0 end
if dayCount >= tonumber(ARGV[4]) then return 0 end
if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[5]) then return -3 end
` + GEMINI_CAPACITY_LUA + CHECK_TRANSLATION_WORK_BUDGET_LUA + `
redis.call('INCR', KEYS[1]); redis.call('EXPIRE', KEYS[1], 120)
redis.call('INCR', KEYS[2]); redis.call('EXPIRE', KEYS[2], 172800)
redis.call('ZADD', KEYS[3], now + 120000, ARGV[2]); redis.call('EXPIRE', KEYS[3], 180)
` + COMMIT_TRANSLATION_WORK_BUDGET_LUA + COMMIT_GEMINI_CAPACITY_LUA;

const local = { minute: -1, day: '', rpm: 0, daily: 0, active: 0 };
class GeminiConcurrencyExceeded extends Error {
  readonly code = 'GEMINI_CONCURRENCY_EXCEEDED';
  constructor() { super('AI call budget exceeded: concurrent dispatch slots busy'); }
}
function workMetric(reason: string): string {
  return 'app_work_' + (['limit','state_missing','storage','ledger_full','descriptor','duplicate'].includes(reason) ? reason : 'storage');
}
/** Wait only for a busy concurrency slot. Rate limits, kill switches and storage
 * failures never enter this queue and never consume a dispatch permission. */
export interface GeminiSlotRelease {
  (): Promise<void>;
  assertPermit: (minimumMs: number) => Promise<void>;
  /** Retain occupancy after an ambiguous dispatched call. Never refunds usage. */
  holdUnknown?: () => Promise<void>;
  /** Synchronous SDK handoff fence. Does not perform IO or grant a new permit. */
  assertLocalDispatch?: () => void;
}
export async function reserveGeminiCall(redis: Redis | null, maxWaitMs = 0, admission?: GeminiAdmissionDescriptor): Promise<GeminiSlotRelease> {
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 30000) throw Error('Invalid Gemini admission wait');
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try { return await reserveImmediate(redis, admission); }
    catch (error) {
      if (!(error instanceof GeminiConcurrencyExceeded) || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(100 + Math.random() * 100, deadline - Date.now())));
    }
  }
}
async function reserveImmediate(redis: Redis | null, admission?: GeminiAdmissionDescriptor): Promise<GeminiSlotRelease> {
  if (!geminiCallsEnabled()) throw new Error('AI calls disabled');
  const capacity = planGeminiCapacity(admission);
  let translationWork: ReturnType<typeof planTranslationWorkBudget>;
  try { translationWork = planTranslationWorkBudget(admission); }
  catch (error) {
    if (error instanceof TranslationWorkBudgetExceeded) recordGeminiCapacityDecision('enforce', workMetric(error.reason), false);
    throw error;
  }
  if (capacity.globalReserve > GEMINI_BUDGET.concurrent) throw Error('Invalid Gemini capacity configuration');
  const now = Date.now(), minute = Math.floor(now / 60000), day = new Date(now).toISOString().slice(0, 10);
  if (!redis) {
    if (translationWork) {
      recordGeminiCapacityDecision('enforce', 'app_work_storage', false);
      throw new TranslationWorkBudgetExceeded('storage');
    }
    if (process.env.NODE_ENV === 'production') throw new Error('AI budget storage unavailable');
    // Enforcement is a distributed contract; development cannot silently replace
    // the Redis rolling ledger with a process-local approximation.
    if (capacity.mode === 'enforce') throw new GeminiCapacityExceeded('storage');
    if (local.minute !== minute) { local.minute = minute; local.rpm = 0; }
    if (local.day !== day) { local.day = day; local.daily = 0; }
    if (local.rpm >= GEMINI_BUDGET.rpm || local.daily >= geminiDailyCallLimit(admission))
      throw new Error('AI call budget exceeded');
    if (local.active >= GEMINI_BUDGET.concurrent) throw new GeminiConcurrencyExceeded();
    local.rpm++; local.daily++; local.active++;
    recordGeminiCapacityDecision(capacity.mode, capacity.reason, true);
    let released = false;
    let heldUnknown = false;
    return Object.assign(async () => { if (!released && !heldUnknown) { released = true; local.active--; } },
      {assertPermit: async (_minimumMs: number) => { if(released || heldUnknown || !geminiCallsEnabled()) throw Error('Gemini slot expired'); },
        holdUnknown: async () => {
          if (!GEMINI_UNKNOWN_EXPOSURE_HOLD_MS || released || heldUnknown) return;
          heldUnknown = true;
          const remaining = Math.max(0, Math.min(now + 120000, Date.now() + GEMINI_UNKNOWN_EXPOSURE_HOLD_MS) - Date.now());
          const timer = setTimeout(() => { if (!released) { released = true; local.active--; } }, remaining);
          timer.unref();
        }, assertLocalDispatch: () => {}});
  }
  const token = randomUUID(), slots = 'gemini:budget:active';
  const scopeKey = (capacity.ledger ? GEMINI_MODEL_LEDGER_V2_PREFIX : GEMINI_CAPACITY_SCOPE_PREFIX) + (capacity.scope || 'unscoped');
  // Anchor before the reservation RPC; time spent waiting for its reply is
  // consumed rather than added to the permitted dispatch window.
  const reservationStarted = performance.now();
  const modelEnforced = capacity.mode === 'enforce' && !!capacity.profile && capacity.reason === 'ok';
  const ledgerIdentity = JSON.stringify(capacity.ledger ?? null);
  let dispatchHorizon = reservationStarted + (modelEnforced ? Math.min(120000, capacity.profile!.dispatchWindowMs,
    capacity.deadlineAt ? Math.max(0, capacity.deadlineAt - Date.now()) : 120000) : 0);
  const workConfig = getTranslationWorkBudgetConfig();
  const reserve = (at: number) => redis.eval(RESERVE_GEMINI_CALL, 7,
    `gemini:budget:minute:${Math.floor(at / 60000)}`, `gemini:budget:day:${new Date(at).toISOString().slice(0, 10)}`, slots,
    GEMINI_KILL_SWITCH_KEY, GEMINI_CAPACITY_CLASS_KEY, scopeKey,
    translationWork && workConfig.enabled ? workConfig.key : 'translation:work-budget:unused',
    at, token, GEMINI_BUDGET.rpm, geminiDailyCallLimit(admission), GEMINI_BUDGET.concurrent, Math.floor(at / 60000), Math.floor(at / 86400000),
    JSON.stringify(capacity), translationWork ? JSON.stringify(translationWork) : '');
  let raw: unknown;
  try {
    raw = await reserve(now);
    if (raw === -2) {
      const clock = await redis.time();
      raw = await reserve(Number(clock[0]) * 1000 + Math.floor(Number(clock[1]) / 1000));
    }
  }
  catch (error) {
    if (!translationWork) throw error;
    recordGeminiCapacityDecision('enforce', 'app_work_storage', false);
    throw new TranslationWorkBudgetExceeded('storage');
  }
  const ok = Number(Array.isArray(raw) ? raw[0] : raw);
  const reason = Array.isArray(raw) ? String(raw[1]) : capacity.reason;
  recordGeminiCapacityDecision(ok === -11 ? 'enforce' : capacity.mode,
    ok === -11 ? workMetric(reason) : ok === -10 || ok === 1 ? reason : 'legacy_budget', ok === 1);
  if (ok === -1) throw new Error('AI calls disabled');
  if (ok === -2) throw new Error('AI budget clock mismatch');
  if (ok === -3) throw new GeminiConcurrencyExceeded();
  if (ok === -11) throw new TranslationWorkBudgetExceeded(reason);
  if (ok === -10) throw new GeminiCapacityExceeded(reason as GeminiCapacityPlan['reason'], Number(Array.isArray(raw) ? raw[2] : 0));
  if (ok !== 1) throw new Error('AI call budget exceeded');
  const modelLedgerV2Tracked = !!capacity.ledger && Array.isArray(raw) && Number(raw[3]) === 1;
  let released = false;
  let heldUnknown = false;
  let holdPromise: Promise<void> | undefined;
  const assertLocalDispatch = () => {
    if (!modelEnforced) return;
    if (released || heldUnknown || !geminiCallsEnabled() || performance.now() >= dispatchHorizon)
      throw Error('Gemini local dispatch window expired');
    const current = planGeminiCapacity(admission);
    if (current.mode !== capacity.mode || current.signature !== capacity.signature || current.reason !== capacity.reason
      || current.tokens !== capacity.tokens || current.background !== capacity.background || current.deadlineAt !== capacity.deadlineAt
      || JSON.stringify(current.ledger ?? null) !== ledgerIdentity)
      throw Error('Gemini capacity permit changed');
  };
  return Object.assign(async () => {
    if (!released && !heldUnknown) {
      released = true;
      if (modelLedgerV2Tracked) {
        await redis.eval(READ_GEMINI_MODEL_LEDGER_V2_LUA + `
          local s,reason=readModelLedgerV2(KEYS[3],ARGV[2],ARGV[3],tonumber(ARGV[4]))
          if not s or not s.records[ARGV[1]] then return redis.error_reply('Missing Gemini model release evidence') end
          s.records[ARGV[1]].released=true
          redis.call('SET',KEYS[3],cjson.encode(s))
          redis.call('ZREM',KEYS[1],ARGV[1]); redis.call('HDEL',KEYS[2],ARGV[1]); return 1`,
        3, slots, GEMINI_CAPACITY_CLASS_KEY, scopeKey, token,
        capacity.ledger!.epoch, capacity.signature, capacity.ledger!.maxRecords).catch(() => {});
        return;
      }
      if (capacity.ledger) {
        // Failed shadow observation did not commit a model record.
        await redis.eval(`redis.call('ZREM',KEYS[1],ARGV[1]); redis.call('HDEL',KEYS[2],ARGV[1]); return 1`,
          2, slots, GEMINI_CAPACITY_CLASS_KEY, token).catch(() => {});
        return;
      }
      // Releasing active occupancy never refunds rolling RPM/input reservations.
      await redis.eval(`redis.call('ZREM',KEYS[1],ARGV[1]); redis.call('HDEL',KEYS[2],ARGV[1])
        local raw=redis.call('HGET',KEYS[3],ARGV[1])
        if raw then local e=cjson.decode(raw); e.released=true; redis.call('HSET',KEYS[3],ARGV[1],cjson.encode(e)) end
        return 1`, 3, slots, GEMINI_CAPACITY_CLASS_KEY, scopeKey, token).catch(() => {});
    }
  },
    {holdUnknown: async () => {
      if (!GEMINI_UNKNOWN_EXPOSURE_HOLD_MS || released) return;
      if (heldUnknown) return holdPromise;
      // Fence ordinary release before the RPC: a timeout may hide a committed
      // hold, so finally must never remove this owner's original lease either.
      heldUnknown = true;
      holdPromise = (async () => {
        if (modelLedgerV2Tracked) {
          const result: unknown = await redis.eval(READ_GEMINI_MODEL_LEDGER_V2_LUA + `
            local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
            local raw=redis.call('ZSCORE',KEYS[1],ARGV[1]); if not raw then return {0,0} end
            local current=tonumber(raw); if not current or current~=math.floor(current) then return redis.error_reply('Invalid Gemini active lease') end
            if current<=now then return {0,current} end
            local s,reason=readModelLedgerV2(KEYS[2],ARGV[3],ARGV[4],tonumber(ARGV[5]))
            local e=s and s.records[ARGV[1]]
            if not e or e.released then return redis.error_reply('Missing Gemini model hold evidence') end
            local untilMs=math.min(current,e.untilMs,now+tonumber(ARGV[2]))
            if untilMs<=now then return redis.error_reply('Expired Gemini model hold evidence') end
            e.untilMs=untilMs; redis.call('SET',KEYS[2],cjson.encode(s))
            redis.call('ZADD',KEYS[1],untilMs,ARGV[1]); return {1,untilMs}`,
          2, slots, scopeKey, token, GEMINI_UNKNOWN_EXPOSURE_HOLD_MS,
          capacity.ledger!.epoch, capacity.signature, capacity.ledger!.maxRecords);
          if (!Array.isArray(result) || result.length !== 2 || ![0,1].includes(result[0])
            || !Number.isSafeInteger(result[1]) || result[1] < 0) throw Error('Invalid Gemini unknown hold response');
          return;
        }
        const result: unknown = await redis.eval(`
          local clock=redis.call('TIME'); local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
          local raw=redis.call('ZSCORE',KEYS[1],ARGV[1]); if not raw then return {0,0} end
          local current=tonumber(raw)
          if not current or current~=math.floor(current) or current<0 then return redis.error_reply('Invalid Gemini active lease') end
          if current<=now then return {0,current} end
          local holdUntil=math.min(current,now+tonumber(ARGV[2]))
          local entry=nil
          if ARGV[3]~='' then
            if redis.call('HGET',KEYS[2],'_signature')~=ARGV[3] then return redis.error_reply('Invalid Gemini capacity hold ledger') end
            local encoded=redis.call('HGET',KEYS[2],ARGV[1]); if not encoded then return redis.error_reply('Missing Gemini capacity hold entry') end
            local ok,value=pcall(cjson.decode,encoded)
            if not ok or type(value)~='table' or type(value.untilMs)~='number' or value.untilMs~=math.floor(value.untilMs)
              or type(value.released)~='boolean' or value.released then return redis.error_reply('Invalid Gemini capacity hold entry') end
            entry=value; holdUntil=math.min(holdUntil,entry.untilMs)
            if holdUntil<=now then return redis.error_reply('Expired Gemini capacity hold entry') end
          end
          -- Preserve classification and rolling quota entries; only bound this
          -- existing owner's active horizon. Never create or extend a lease.
          if entry then entry.untilMs=holdUntil; redis.call('HSET',KEYS[2],ARGV[1],cjson.encode(entry)) end
          redis.call('ZADD',KEYS[1],holdUntil,ARGV[1])
          return {1,holdUntil}`,
        2, slots, scopeKey, token, GEMINI_UNKNOWN_EXPOSURE_HOLD_MS,
        !capacity.ledger && capacity.profile && capacity.reason === 'ok' ? capacity.signature : '');
        if (!Array.isArray(result) || result.length !== 2 || ![0,1].includes(result[0])
          || typeof result[1] !== 'number' || !Number.isSafeInteger(result[1]) || result[1] < 0)
          throw Error('Invalid Gemini unknown hold response');
      })();
      return holdPromise;
    }, assertLocalDispatch, assertPermit: async (minimumMs: number) => {
      if (!Number.isSafeInteger(minimumMs) || minimumMs < 0 || minimumMs > 120000) throw Error('Invalid Gemini permit duration');
      if(released || heldUnknown || !geminiCallsEnabled()) throw Error('Gemini slot expired');
      if (capacity.mode === 'enforce') {
        const current = planGeminiCapacity(admission);
        if (current.mode !== capacity.mode || current.signature !== capacity.signature || current.reason !== capacity.reason
          || current.tokens !== capacity.tokens || current.background !== capacity.background || current.deadlineAt !== capacity.deadlineAt
          || JSON.stringify(current.ledger ?? null) !== ledgerIdentity)
          throw Error('Gemini capacity permit changed');
      }
      const assertionStarted = performance.now();
      if (modelEnforced && modelLedgerV2Tracked) {
        const reply: unknown = await redis.eval(READ_GEMINI_MODEL_LEDGER_V2_LUA + `
          local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
          local untilMs=tonumber(redis.call('ZSCORE',KEYS[1],ARGV[1]) or '0')
          if redis.call('EXISTS',KEYS[2])~=0 or untilMs<=now+tonumber(ARGV[2]) then return {0,0} end
          local s,reason=readModelLedgerV2(KEYS[3],ARGV[3],ARGV[4],tonumber(ARGV[5]))
          local e=s and s.records[ARGV[1]]
          if not e or e.released then return {0,0} end
          local latest=math.min(untilMs,e.untilMs,e.sendNotAfter)
          if tonumber(ARGV[6])>0 then latest=math.min(latest,tonumber(ARGV[6])) end
          if latest<=now+tonumber(ARGV[2]) then return {0,0} end
          return {1,latest-now}`,
        3,slots,GEMINI_KILL_SWITCH_KEY,scopeKey,token,minimumMs,
        capacity.ledger!.epoch,capacity.signature,capacity.ledger!.maxRecords,capacity.deadlineAt);
        if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== 1 || !Number.isSafeInteger(reply[1]) || reply[1] <= 0)
          throw Error('Gemini slot expired');
        dispatchHorizon = Math.min(dispatchHorizon, assertionStarted + reply[1]);
        assertLocalDispatch();
        return;
      }
      const valid: unknown = await redis.eval(`local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
        local untilMs=tonumber(redis.call('ZSCORE',KEYS[1],ARGV[1]) or '0')
        if redis.call('EXISTS',KEYS[2])~=0 or untilMs<=now+tonumber(ARGV[2]) then return 0 end
        if tonumber(ARGV[5])>0 and tonumber(ARGV[5])<=now+tonumber(ARGV[2]) then return 0 end
        if ARGV[3]~='' then
          if redis.call('HGET',KEYS[3],'_signature')~=ARGV[3] then return 0 end
          local raw=redis.call('HGET',KEYS[3],ARGV[1]); if not raw then return 0 end
          local e=cjson.decode(raw); if e.released or e.untilMs<=now+tonumber(ARGV[2]) or not e.sendNotAfter or e.sendNotAfter<=now+tonumber(ARGV[2]) then return 0 end
          return {1,math.min(untilMs,e.untilMs,e.sendNotAfter)-now}
        end
        return 1`,
        3,slots,GEMINI_KILL_SWITCH_KEY,scopeKey,token,minimumMs,
        capacity.mode === 'enforce' && capacity.profile && capacity.reason === 'ok' ? capacity.signature : '',
        capacity.mode, capacity.mode === 'enforce' ? capacity.deadlineAt : 0);
      if(Number(Array.isArray(valid) ? valid[0] : valid)!==1) throw Error('Gemini slot expired');
      if (modelEnforced) {
        if (!Array.isArray(valid) || !Number.isSafeInteger(valid[1]) || valid[1] <= 0) throw Error('Gemini slot expired');
        dispatchHorizon = Math.min(dispatchHorizon, assertionStarted + valid[1]);
        assertLocalDispatch();
      }
    }});
}
