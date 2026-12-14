import { createHash } from 'node:crypto';
import type Redis from 'ioredis';
import type { GeminiAdmissionDescriptor } from './gemini-capacity';

/** Internal application work score, not Google TPM, a tokenizer or a charge.
 * Reservations retain their complete byte/output/thinking estimate for 60s.
 * Success, HTTP deadlines, unknown outcomes and release never refund it. */
export const TRANSLATION_WORK_BUDGET_PREFIX = 'translation:work-budget:v1:';
export const TRANSLATION_WORK_BUDGET_WINDOW_MS = 60000;
export type TranslationWorkBudgetConfig = { enabled: false } | {
  enabled: true; unitsPer60s: number; epoch: string; maxRecords: number; key: string; signature: string;
};
export interface TranslationWorkBudgetPlan {
  epoch: string; signature: string; maxRecords: number; unitsPer60s: number; units: number;
}
export class TranslationWorkBudgetExceeded extends Error {
  readonly code = 'TRANSLATION_WORK_BUDGET_EXCEEDED';
  constructor(readonly reason: string) { super('Translation application work budget unavailable'); }
}
export function getTranslationWorkBudgetConfig(): TranslationWorkBudgetConfig {
  const flag = process.env.TRANSLATION_WORK_BUDGET_ENABLED ?? 'false';
  if (flag !== 'true' && flag !== 'false') throw Error('Invalid TRANSLATION_WORK_BUDGET_ENABLED');
  if (flag === 'false') return { enabled: false };
  if (process.env.TRANSLATION_PROVIDER_DISPATCH_V2_ENABLED !== 'true')
    throw Error('Translation work budget requires paid dispatch v2');
  const read = (key: string, fallback: string | undefined, min: number, max: number): number => {
    const raw = process.env[key] ?? fallback;
    if (!raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min || Number(raw) > max)
      throw Error('Invalid ' + key);
    return Number(raw);
  };
  const unitsPer60s = read('TRANSLATION_WORK_BUDGET_UNITS_PER_60S', undefined, 1, 1_000_000_000_000);
  const maxRecords = read('TRANSLATION_WORK_BUDGET_MAX_RECORDS', '512', 240, 2048);
  const epoch = process.env.TRANSLATION_WORK_BUDGET_EPOCH ?? '';
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(epoch)) throw Error('Invalid TRANSLATION_WORK_BUDGET_EPOCH');
  const signature = createHash('sha256').update(JSON.stringify(['app-work-score-v1', epoch,
    TRANSLATION_WORK_BUDGET_WINDOW_MS, unitsPer60s, maxRecords])).digest('hex');
  return { enabled: true, unitsPer60s, epoch, maxRecords, key: TRANSLATION_WORK_BUDGET_PREFIX + epoch, signature };
}
export function planTranslationWorkBudget(admission?: GeminiAdmissionDescriptor): TranslationWorkBudgetPlan | null {
  const config = getTranslationWorkBudgetConfig();
  if (!config.enabled || admission?.translationWork === undefined) return null;
  const stamp = admission.translationWork;
  const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= 1_000_000_000;
  if (stamp?.kind !== 'billable-text-v1' || admission.operation !== 'generate'
    || admission.input?.kind !== 'verified-upper-bound' || !integer(admission.input.tokens, 1)
    || !integer(admission.outputCap, 1) || !integer(admission.thinkingCap)
    || !integer(stamp.upperUnits, 1)
    || stamp.upperUnits !== admission.input.tokens + admission.outputCap + admission.thinkingCap)
    throw new TranslationWorkBudgetExceeded('descriptor');
  return { epoch: config.epoch, signature: config.signature, maxRecords: config.maxRecords,
    unitsPer60s: config.unitsPer60s, units: stamp.upperUnits };
}

/** Bounded persistent JSON with independent summaries detects accidental loss
 * and partial corruption. It cannot detect a consistently rolled-back valid
 * snapshot or privileged coordinated edits. No raw text or user/request IDs.
 * Validation/pruning is in memory; only the combined successful claim writes. */
export const READ_TRANSLATION_WORK_BUDGET_LUA = `
local function readTranslationWorkBudget(key,p,now)
  local kind=redis.call('TYPE',key).ok
  if kind=='none' then return nil,'state_missing' end
  if kind~='string' or redis.call('PTTL',key)~=-1 then return nil,'storage' end
  local raw=redis.call('GET',key)
  if not raw or #raw>p.maxRecords*160+2048 then return nil,'storage' end
  local ok,s=pcall(cjson.decode,raw)
  local function integer(n,lo,hi) return type(n)=='number' and n==math.floor(n) and n>=lo and n<=hi end
  if not ok or type(s)~='table' or s.version~=1 or s.epoch~=p.epoch or s.signature~=p.signature
    or not integer(s.count,0,p.maxRecords) or not integer(s.units,0,p.maxRecords*1000000000)
    or not integer(s.lastAt,1,now) or type(s.records)~='table' then return nil,'storage' end
  local count=0; local units=0; local liveCount=0; local liveUnits=0; local expired={}
  for id,e in pairs(s.records) do
    count=count+1
    if count>p.maxRecords or type(id)~='string' or #id~=36 or not string.match(id,'^[a-f0-9-]+$')
      or type(e)~='table' or not integer(e.at,1,s.lastAt) or not integer(e.units,1,1000000000)
      then return nil,'storage' end
    units=units+e.units
    if e.at+60000>now then liveCount=liveCount+1; liveUnits=liveUnits+e.units
    else table.insert(expired,id) end
  end
  if count~=s.count or units~=s.units then return nil,'storage' end
  for _,id in ipairs(expired) do s.records[id]=nil end
  s.count=liveCount; s.units=liveUnits
  return s,'ok'
end
`;

/** Included after all legacy/model checks and before any new counter commit. */
export const CHECK_TRANSLATION_WORK_BUDGET_LUA = READ_TRANSLATION_WORK_BUDGET_LUA + `
local translationWork=nil; local translationWorkState=nil; local translationWorkEncoded=nil
if ARGV[9] and ARGV[9]~='' then
  local ok,p=pcall(cjson.decode,ARGV[9])
  if not ok or type(p)~='table' or type(p.maxRecords)~='number' or p.maxRecords%1~=0
    or p.maxRecords<240 or p.maxRecords>2048 or type(p.unitsPer60s)~='number'
    or p.unitsPer60s%1~=0 or p.unitsPer60s<1 or p.unitsPer60s>1000000000000
    or type(p.units)~='number' or p.units%1~=0 or p.units<1 or p.units>1000000000
    or type(p.epoch)~='string' or #p.epoch<16 or #p.epoch>80
    or type(p.signature)~='string' or #p.signature~=64 then return {-11,'descriptor'} end
  translationWork=p
  local reason=nil
  translationWorkState,reason=readTranslationWorkBudget(KEYS[7],p,now)
  if not translationWorkState then return {-11,reason} end
  if translationWorkState.records[ARGV[2]] then return {-11,'duplicate'} end
  if translationWorkState.count>=p.maxRecords then return {-11,'ledger_full'} end
  if translationWorkState.units+p.units>p.unitsPer60s then return {-11,'limit'} end
  translationWorkState.records[ARGV[2]]={at=now,units=p.units}
  translationWorkState.count=translationWorkState.count+1
  translationWorkState.units=translationWorkState.units+p.units
  translationWorkState.lastAt=now
  translationWorkEncoded=cjson.encode(translationWorkState)
end
`;
export const COMMIT_TRANSLATION_WORK_BUDGET_LUA = `
if translationWorkEncoded then redis.call('SET',KEYS[7],translationWorkEncoded) end
`;

export interface TranslationWorkBudgetInspection {
  enabled: boolean; valid: boolean; initialized: boolean; reason: string;
  epoch?: string; signature?: string; unitsPer60s?: number; maxRecords?: number;
  windowMs?: number; observedAtUnixMs?: number; count?: number; units?: number;
}
/** Read-only current-window aggregate. Never exposes permit records. */
export async function inspectTranslationWorkBudget(redis: Redis): Promise<TranslationWorkBudgetInspection> {
  const config = getTranslationWorkBudgetConfig();
  if (!config.enabled) return { enabled: false, valid: true, initialized: false, reason: 'off' };
  const result: unknown = await redis.eval(READ_TRANSLATION_WORK_BUDGET_LUA + `
    local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
    local p=cjson.decode(ARGV[1]); local s,reason=readTranslationWorkBudget(KEYS[1],p,now)
    if not s then return {0,reason,now,0,0} end
    return {1,'ok',now,s.count,s.units}`, 1, config.key, JSON.stringify(config));
  if (!Array.isArray(result) || result.length !== 5 || ![0, 1].includes(result[0])
    || typeof result[1] !== 'string' || !result.slice(2).every(value => Number.isSafeInteger(value) && value >= 0))
    throw new TranslationWorkBudgetExceeded('storage');
  return { enabled: true, valid: result[0] === 1, initialized: result[1] !== 'state_missing', reason: result[1],
    epoch: config.epoch, signature: config.signature, unitsPer60s: config.unitsPer60s, maxRecords: config.maxRecords,
    windowMs: TRANSLATION_WORK_BUDGET_WINDOW_MS, observedAtUnixMs: result[2],
    ...(result[0] === 1 ? { count: result[3], units: result[4] } : {}) };
}
/** Explicit operator NX bootstrap after the prior fleet/window is accounted for.
 * Never called by admission/startup; missing state is never recreated there. */
export async function initializeTranslationWorkBudget(redis: Redis): Promise<boolean> {
  const config = getTranslationWorkBudgetConfig();
  if (!config.enabled) throw Error('Translation work budget is disabled');
  const result = await redis.eval(`
    local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
    local p=cjson.decode(ARGV[1])
    local s={version=1,epoch=p.epoch,signature=p.signature,count=0,units=0,lastAt=now,records={}}
    return redis.call('SET',KEYS[1],cjson.encode(s),'NX') and 1 or 0`, 1, config.key, JSON.stringify(config));
  if (result !== 0 && result !== 1) throw new TranslationWorkBudgetExceeded('storage');
  const inspection = await inspectTranslationWorkBudget(redis);
  if (!inspection.valid) throw new TranslationWorkBudgetExceeded(inspection.reason);
  return result === 1;
}
