import { createHash } from 'crypto';
import type Redis from 'ioredis';
import { GeminiModelLedgerV2, GEMINI_MODEL_LEDGER_V2_PREFIX, READ_GEMINI_MODEL_LEDGER_V2_LUA } from './gemini-model-ledger';

export type GeminiTaskClass = 'online' | 'background' | 'critical';
export type GeminiOperation = 'generate' | 'embed' | 'count' | 'cache-create';
export interface GeminiAdmissionDescriptor {
  project: string;
  model: string;
  operation: GeminiOperation;
  taskClass: GeminiTaskClass;
  input: { kind: 'exact' | 'verified-upper-bound' | 'unknown'; tokens?: number };
  profileVersion?: string;
  deadlineAt?: number;
  outputCap?: number;
  thinkingCap?: number;
  /** Trusted paid final-request work estimate. Never client-provided or Google TPM. */
  translationWork?: { kind: 'billable-text-v1'; upperUnits: number };
}
export interface GeminiCapacityProfile {
  id: string;
  project: string;
  model: string;
  aliases?: string[];
  operations: GeminiOperation[];
  rpm: number;
  inputTpm: number;
  maxActive: number;
  onlineReserveRpm: number;
  onlineReserveInputTpm: number;
  onlineReserveActive: number;
  minStartIntervalMs: number;
  dispatchWindowMs: number;
}
export interface GeminiCapacityConfig {
  mode: 'off' | 'shadow' | 'enforce';
  globalOnlineReserveActive: number;
  profiles: GeminiCapacityProfile[];
  modelLedger?: GeminiModelLedgerV2;
}
export type GeminiCapacityReason = 'ok' | 'off' | 'out_of_scope' | 'profile_missing'
  | 'missing_descriptor' | 'invalid_descriptor' | 'input_unknown' | 'deadline'
  | 'global_background_active' | 'rpm' | 'input_tpm' | 'background_rpm'
  | 'background_input_tpm' | 'active' | 'background_active' | 'start_pacing'
  | 'profile_changed' | 'state_missing' | 'ledger_full' | 'storage';
export const GEMINI_CAPACITY_CLASS_KEY = 'gemini:capacity:v1:classes';
export const GEMINI_CAPACITY_SCOPE_PREFIX = 'gemini:capacity:v1:scope:';
const operations: GeminiOperation[] = ['generate', 'embed', 'count', 'cache-create'];
const alias = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._/-]{1,128}$/.test(v);
const integer = (v: unknown, min = 0, max = 1_000_000_000_000): v is number => Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;
const invalidConfig = (): never => { throw new Error('Invalid Gemini capacity configuration'); };
let cachedSettings = '', cachedConfig: GeminiCapacityConfig | undefined;

/** No quotas are guessed. Profiles identify shared project/model quota groups;
 * API-key fingerprints are deliberately not a source of independent capacity.
 * Enforce with no profiles is an explicit global-only policy when a positive
 * online active reserve is configured. It enforces no provider RPM/input TPM. */
export function getGeminiCapacityConfig(): GeminiCapacityConfig {
  const settings = JSON.stringify([process.env.GEMINI_CAPACITY_MODE,
    process.env.GEMINI_CAPACITY_PROFILES_JSON, process.env.GEMINI_CAPACITY_GLOBAL_ONLINE_RESERVE_ACTIVE,
    process.env.NODE_ENV, process.env.GEMINI_MODEL_LEDGER_V2_ENABLED,
    process.env.GEMINI_MODEL_LEDGER_V2_EPOCH, process.env.GEMINI_MODEL_LEDGER_V2_MAX_RECORDS]);
  if (cachedConfig && settings === cachedSettings) return cachedConfig;
  const mode = process.env.GEMINI_CAPACITY_MODE ?? 'shadow';
  if (!['off', 'shadow', 'enforce'].includes(mode)) return invalidConfig();
  const reserve = process.env.GEMINI_CAPACITY_GLOBAL_ONLINE_RESERVE_ACTIVE ?? '0';
  if (!/^(0|[1-9]\d*)$/.test(reserve) || !integer(Number(reserve), 0, 1000)) return invalidConfig();
  let raw: unknown;
  try { raw = JSON.parse(process.env.GEMINI_CAPACITY_PROFILES_JSON ?? '[]'); } catch { return invalidConfig(); }
  if (!Array.isArray(raw) || raw.length > 32
    || (mode === 'enforce' && raw.length === 0 && Number(reserve) === 0)) return invalidConfig();
  // This release supports production observation and global occupancy protection.
  // Model enforcement awaits physical-send fencing and ledger-integrity work;
  // component experiments must not be mistaken for production readiness.
  if (process.env.NODE_ENV !== 'test' && mode === 'enforce' && raw.length > 0)
    throw new Error('Gemini model-profile enforcement is unsupported in this release');
  const ledgerFlag = process.env.GEMINI_MODEL_LEDGER_V2_ENABLED ?? 'false';
  if (ledgerFlag !== 'true' && ledgerFlag !== 'false') return invalidConfig();
  let modelLedger: GeminiModelLedgerV2 | undefined;
  if (ledgerFlag === 'true') {
    const epoch = process.env.GEMINI_MODEL_LEDGER_V2_EPOCH ?? '';
    const maximum = process.env.GEMINI_MODEL_LEDGER_V2_MAX_RECORDS ?? '512';
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(epoch) || !/^[1-9]\d*$/.test(maximum)
      || !integer(Number(maximum), 1, 2048)) return invalidConfig();
    modelLedger = { version: 2, epoch, maxRecords: Number(maximum) };
  }
  const allowed = new Set(['id', 'project', 'model', 'aliases', 'operations', 'rpm', 'inputTpm', 'maxActive',
    'onlineReserveRpm', 'onlineReserveInputTpm', 'onlineReserveActive', 'minStartIntervalMs', 'dispatchWindowMs']);
  const profiles: GeminiCapacityProfile[] = raw.map(p => {
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !allowed.has(k))
      || !alias(p.id) || !alias(p.project) || !alias(p.model)) return invalidConfig();
    const ops = p.operations ?? ['generate'];
    const aliases = p.aliases ?? [];
    if (!Array.isArray(ops) || !ops.length || new Set(ops).size !== ops.length || ops.some(op => !operations.includes(op))
      || !Array.isArray(aliases) || aliases.length > 16 || aliases.some(v => !alias(v))
      || new Set([p.model, ...aliases]).size !== aliases.length + 1) return invalidConfig();
    const value: GeminiCapacityProfile = { ...p, operations: [...ops], aliases: [...aliases],
      onlineReserveRpm: p.onlineReserveRpm ?? 0, onlineReserveInputTpm: p.onlineReserveInputTpm ?? 0,
      onlineReserveActive: p.onlineReserveActive ?? 0, minStartIntervalMs: p.minStartIntervalMs ?? 0,
      dispatchWindowMs: p.dispatchWindowMs ?? 10000 };
    if (!integer(value.rpm, 1, 100000) || !integer(value.inputTpm, 1) || !integer(value.maxActive, 1, 1000)
      || !integer(value.onlineReserveRpm, 0, value.rpm) || !integer(value.onlineReserveInputTpm, 0, value.inputTpm)
      || !integer(value.onlineReserveActive, 0, value.maxActive) || !integer(value.minStartIntervalMs, 0, 60000)
      || !integer(value.dispatchWindowMs, 6000, 30000)) return invalidConfig();
    return value;
  });
  const ids = new Set<string>(), routes = new Set<string>();
  for (const p of profiles) {
    const id = JSON.stringify([p.project, p.id]);
    if (ids.has(id)) return invalidConfig();
    ids.add(id);
    for (const model of [p.model, ...p.aliases!]) for (const op of p.operations) {
      const route = JSON.stringify([p.project, model, op]);
      if (routes.has(route)) return invalidConfig();
      routes.add(route);
    }
  }
  cachedSettings = settings;
  return cachedConfig = { mode: mode as GeminiCapacityConfig['mode'], globalOnlineReserveActive: Number(reserve), profiles,
    ...(modelLedger ? { modelLedger } : {}) };
}

export interface GeminiCapacityPlan {
  mode: 'off' | 'shadow' | 'enforce';
  background: boolean;
  reason: GeminiCapacityReason;
  tokens: number;
  deadlineAt: number;
  globalReserve: number;
  scope: string;
  signature: string;
  profile?: GeminiCapacityProfile;
  ledger?: GeminiModelLedgerV2;
}
const scopeHash = (p: GeminiCapacityProfile) => createHash('sha256').update(JSON.stringify([p.project, p.id])).digest('hex');
export function planGeminiCapacity(admission?: GeminiAdmissionDescriptor): GeminiCapacityPlan {
  const config = getGeminiCapacityConfig();
  const plan: GeminiCapacityPlan = { mode: config.mode, background: true, reason: 'ok', tokens: 0,
    deadlineAt: 0, globalReserve: config.globalOnlineReserveActive, scope: '', signature: '' };
  if (config.mode === 'off') return { ...plan, reason: 'off' };
  const globalOnly = config.mode === 'enforce' && !config.profiles.length && config.globalOnlineReserveActive > 0;
  // Legacy callers have no trustworthy task classification. Count them against
  // background capacity rather than letting them consume the online reserve.
  if (!admission) return { ...plan, reason: globalOnly ? 'out_of_scope'
    : config.profiles.length ? 'missing_descriptor' : 'profile_missing' };
  if (!alias(admission.project) || !alias(admission.model) || !operations.includes(admission.operation)
    || !['online', 'background', 'critical'].includes(admission.taskClass) || !admission.input
    || !['exact', 'verified-upper-bound', 'unknown'].includes(admission.input.kind)
    || (admission.deadlineAt !== undefined && !integer(admission.deadlineAt, 1, Number.MAX_SAFE_INTEGER)))
    return { ...plan, reason: 'invalid_descriptor' };
  plan.background = admission.taskClass === 'background';
  plan.deadlineAt = admission.deadlineAt ?? 0;
  const p = config.profiles.find(p => p.project === admission.project && [p.model, ...p.aliases!].includes(admission.model)
    && p.operations.includes(admission.operation));
  if (!p) return { ...plan, reason: globalOnly || config.profiles.length ? 'out_of_scope' : 'profile_missing' };
  plan.profile = p;
  if (config.modelLedger) plan.ledger = config.modelLedger;
  plan.scope = scopeHash(p);
  plan.signature = createHash('sha256').update(JSON.stringify([p.project, p.id, p.model,
    [...p.aliases!].sort(), [...p.operations].sort(), p.rpm, p.inputTpm, p.maxActive,
    p.onlineReserveRpm, p.onlineReserveInputTpm, p.onlineReserveActive, p.minStartIntervalMs, p.dispatchWindowMs,
    ...(config.modelLedger ? [config.modelLedger] : [])])).digest('hex');
  if (admission.input.kind === 'unknown' || !integer(admission.input.tokens, 0, 1_000_000_000))
    return { ...plan, reason: 'input_unknown' };
  plan.tokens = admission.input.tokens!;
  return plan;
}
export class GeminiCapacityExceeded extends Error {
  readonly code = 'GEMINI_CAPACITY_EXCEEDED';
  constructor(readonly reason: GeminiCapacityReason, readonly retryAfterMs = 0) {
    super(`AI capacity unavailable: ${reason}`);
  }
}
const counters = new Map<string, number>();
const metricReasons = new Set(['ok', 'off', 'out_of_scope', 'profile_missing', 'missing_descriptor', 'invalid_descriptor',
  'input_unknown', 'deadline', 'global_background_active', 'rpm', 'input_tpm', 'background_rpm',
  'background_input_tpm', 'active', 'background_active', 'start_pacing', 'profile_changed', 'state_missing', 'ledger_full', 'storage', 'legacy_budget',
  'app_work_limit', 'app_work_state_missing', 'app_work_storage', 'app_work_ledger_full', 'app_work_descriptor', 'app_work_duplicate']);
export function recordGeminiCapacityDecision(mode: string, reason: string, admitted: boolean): void {
  // Fixed reason/mode vocabulary; no request IDs, text, credentials or model aliases.
  const key = `${['off', 'shadow', 'enforce'].includes(mode) ? mode : 'other'}:${metricReasons.has(reason) ? reason : 'other'}:${admitted ? 'admitted' : 'denied'}`;
  counters.set(key, (counters.get(key) ?? 0) + 1);
}
export function geminiCapacitySnapshot(): Record<string, number> { return Object.fromEntries(counters); }

/** Lua runs inside the same script as the legacy budget. It evaluates every
 * gate before committing any call counter, rolling entry or active lease.
 * Entries conservatively cover the rolling minute after the latest permitted
 * local dispatch, not a claim to know provider acceptance or remote GPU work.
 * Released/unknown calls retain rolling RPM/input usage for the whole window. */
export const GEMINI_CAPACITY_LUA = READ_GEMINI_MODEL_LEDGER_V2_LUA + `
local capacity=nil
local capacityReason='off'
local capacityRetry=0
local profile=nil
local bgCount=0
local modelLedgerV2=nil
local modelLedgerV2Committed=0
local function capacityResult(code,reason,retry)
  if ARGV[8] then return {code,reason or capacityReason,retry or capacityRetry,modelLedgerV2Committed} end
  return code
end
local function evaluateCapacity()
if ARGV[8] then
  local ok,value=pcall(cjson.decode,ARGV[8]); if not ok then return redis.error_reply('Invalid Gemini capacity plan') end
  capacity=value
  capacityReason=capacity.reason
  if capacity.mode~='off' then
    local classType=redis.call('TYPE',KEYS[5]).ok
    if classType~='none' and classType~='hash' then return redis.error_reply('Invalid Gemini capacity classification ledger') end
    local live=redis.call('ZRANGE',KEYS[3],0,-1)
    for _,id in ipairs(live) do
      local class=redis.call('HGET',KEYS[5],id)
      if not class or string.sub(class,-2)~=':o' then bgCount=bgCount+1 end
    end
    if capacity.reason=='ok' or capacity.reason=='out_of_scope' or capacity.reason=='profile_missing' then
      if capacity.deadlineAt>0 and capacity.deadlineAt<=now then capacityReason='deadline'
      elseif capacity.background and bgCount>=math.max(0,tonumber(ARGV[5])-capacity.globalReserve) then capacityReason='global_background_active' end
    end
    profile=capacity.profile
    if profile then
      local count=0; local input=0; local bgCalls=0; local bgInput=0; local active=0; local bgActive=0; local latest=0
      local signature=nil
      local entries={}; local rawSize=0
      if capacity.ledger then
        if capacity.ledger.version~=2 or type(capacity.ledger.maxRecords)~='number'
          or capacity.ledger.maxRecords<1 or capacity.ledger.maxRecords>2048 then return redis.error_reply('Invalid Gemini model ledger configuration') end
        local failure=nil
        modelLedgerV2,failure=readModelLedgerV2(KEYS[6],capacity.ledger.epoch,capacity.signature,capacity.ledger.maxRecords)
        if not modelLedgerV2 then capacityReason=failure
        else entries=modelLedgerV2.records; signature=modelLedgerV2.signature end
      else
        local raw=redis.call('HGETALL',KEYS[6]); rawSize=#raw
        for i=1,#raw,2 do
          if raw[i]=='_signature' then signature=raw[i+1]
          else
            local ok,e=pcall(cjson.decode,raw[i+1])
            if not ok or type(e)~='table' or type(e.at)~='number' or type(e.tokens)~='number' or e.tokens<0 or e.tokens%1~=0 or type(e.untilMs)~='number' or type(e.background)~='boolean' or type(e.released)~='boolean' then return redis.error_reply('Invalid Gemini capacity ledger') end
            entries[raw[i]]=e
          end
        end
      end
      local expired={}
      for token,e in pairs(entries) do
          local quotaUntil=e.quotaUntilMs or (e.at+60000)
          if quotaUntil>now then
            count=count+1; input=input+e.tokens; latest=math.max(latest,e.at)
            if e.background then bgCalls=bgCalls+1; bgInput=bgInput+e.tokens end
          end
          if not e.released and e.untilMs>now then active=active+1; if e.background then bgActive=bgActive+1 end end
          if quotaUntil<=now and (e.released or e.untilMs<=now) then table.insert(expired,token) end
      end
      -- Only purge after every entry and the stored integrity summaries validate.
      if modelLedgerV2 then
        for _,token in ipairs(expired) do
          modelLedgerV2.count=modelLedgerV2.count-1; modelLedgerV2.tokens=modelLedgerV2.tokens-entries[token].tokens
          entries[token]=nil
        end
        if #expired>0 then redis.call('SET',KEYS[6],cjson.encode(modelLedgerV2)) end
        if modelLedgerV2.count>=capacity.ledger.maxRecords and capacityReason=='ok' then capacityReason='ledger_full'; capacityRetry=1000 end
      elseif not capacity.ledger then
        for _,token in ipairs(expired) do redis.call('HDEL',KEYS[6],token) end
        local last=tonumber(redis.call('HGET',KEYS[5],'_profile:'..capacity.scope) or '0')
        if not signature and (rawSize>0 or last>now-math.max(120000,60000+profile.dispatchWindowMs)) then capacityReason='state_missing'
        elseif signature and signature~=capacity.signature and (count>0 or active>0) then capacityReason='profile_changed' end
      end
      if capacityReason=='ok' then
        if count>=profile.rpm then capacityReason='rpm'; capacityRetry=60000
        elseif input+capacity.tokens>profile.inputTpm then capacityReason='input_tpm'; capacityRetry=60000
        elseif capacity.background and bgCalls>=profile.rpm-profile.onlineReserveRpm then capacityReason='background_rpm'; capacityRetry=60000
        elseif capacity.background and bgInput+capacity.tokens>profile.inputTpm-profile.onlineReserveInputTpm then capacityReason='background_input_tpm'; capacityRetry=60000
        elseif active>=profile.maxActive then capacityReason='active'; capacityRetry=1000
        elseif capacity.background and bgActive>=profile.maxActive-profile.onlineReserveActive then capacityReason='background_active'; capacityRetry=1000
        elseif latest+profile.minStartIntervalMs>now then capacityReason='start_pacing'; capacityRetry=latest+profile.minStartIntervalMs-now end
      end
    end
    if capacity.mode=='enforce' and capacityReason~='ok' and capacityReason~='out_of_scope' then return capacityResult(-10) end
  end
end
end
local inspected,capacityOutcome=pcall(evaluateCapacity)
if not inspected or (type(capacityOutcome)=='table' and capacityOutcome.err) then
  if capacity and capacity.mode=='shadow' then
    capacity=nil; profile=nil; capacityReason='storage'
  else return redis.error_reply('Invalid Gemini capacity ledger') end
elseif capacityOutcome then return capacityOutcome end
`;
export const COMMIT_GEMINI_CAPACITY_LUA = `
local function commitCapacity()
if capacity and capacity.mode~='off' then
  redis.call('HSET',KEYS[5],ARGV[2],(capacity.scope or '')..(capacity.background and ':b' or ':o'))
  redis.call('EXPIRE',KEYS[5],180)
  if profile and capacity.reason=='ok' and capacityReason~='profile_changed' and capacityReason~='state_missing'
    and capacityReason~='storage' and capacityReason~='ledger_full'
    and (not capacity.ledger or (modelLedgerV2 and modelLedgerV2.count<capacity.ledger.maxRecords)) then
    local sendNotAfter=now+profile.dispatchWindowMs
    if capacity.deadlineAt>0 then sendNotAfter=math.min(sendNotAfter,capacity.deadlineAt) end
    local entry={at=now,tokens=capacity.tokens,background=capacity.background,untilMs=now+120000,
      sendNotAfter=sendNotAfter,quotaUntilMs=sendNotAfter+60000,released=false}
    if capacity.ledger then
      if not modelLedgerV2 then return redis.error_reply('Missing Gemini model ledger') end
      modelLedgerV2.records[ARGV[2]]=entry; modelLedgerV2.count=modelLedgerV2.count+1
      modelLedgerV2.tokens=modelLedgerV2.tokens+capacity.tokens
      redis.call('SET',KEYS[6],cjson.encode(modelLedgerV2)); modelLedgerV2Committed=1
    else
      redis.call('HSET',KEYS[6],'_signature',capacity.signature,ARGV[2],cjson.encode(entry))
      redis.call('EXPIRE',KEYS[6],180)
    end
    redis.call('HSET',KEYS[5],'_profile:'..capacity.scope,now)
  end
end
end
local committed=pcall(commitCapacity)
if not committed then
  if capacity and capacity.mode=='shadow' then capacityReason='storage'
  else return redis.error_reply('Could not commit Gemini capacity ledger') end
end
return capacityResult(1)
`;

/** Explicit NX bootstrap after a proven fleet drain, never an admission fallback.
 * Missing/evicted state must be investigated, not silently recreated with quota. */
export async function initializeGeminiModelLedgerV2(redis: Redis, admission: GeminiAdmissionDescriptor): Promise<boolean> {
  const plan = planGeminiCapacity(admission);
  if (!plan.ledger || !plan.profile || plan.reason !== 'ok') throw Error('Gemini model ledger v2 is not configured');
  const key = GEMINI_MODEL_LEDGER_V2_PREFIX + plan.scope;
  return await redis.set(key, JSON.stringify({ version: 2, epoch: plan.ledger.epoch, signature: plan.signature,
    count: 0, tokens: 0, records: {} }), 'NX') === 'OK';
}

/** Read-only, coarse global headroom hint. It never grants a dispatch or probes
 * the provider and deliberately does not promise that a particular input fits. */
export async function backgroundCapacityHint(redis: Redis | null): Promise<{ eligible: boolean; retryAfterMs: number; reason?: string }> {
  const config = getGeminiCapacityConfig();
  if (config.mode !== 'enforce') return { eligible: true, retryAfterMs: 0 };
  if (!redis) return { eligible: false, retryAfterMs: 1000, reason: 'storage' };
  try {
    const clock = await redis.time();
    const now = Number(clock[0]) * 1000 + Math.floor(Number(clock[1]) / 1000);
    const ids = await redis.zrangebyscore('gemini:budget:active', `(${now}`, '+inf');
    const classes = ids.length ? await redis.hmget(GEMINI_CAPACITY_CLASS_KEY, ...ids) : [];
    const background = classes.filter(value => !value?.endsWith(':o')).length;
    const raw = process.env.GEMINI_MAX_CONCURRENCY ?? '8';
    if (!/^(0|[1-9]\d*)$/.test(raw) || !integer(Number(raw), 0, Number.MAX_SAFE_INTEGER)) throw Error('Invalid concurrency');
    if (ids.length >= Number(raw)) return { eligible: false, retryAfterMs: 1000, reason: 'active' };
    if (background >= Math.max(0, Number(raw) - config.globalOnlineReserveActive))
      return { eligible: false, retryAfterMs: 1000, reason: 'global_background_active' };
    return { eligible: true, retryAfterMs: 0 };
  } catch { return { eligible: false, retryAfterMs: 1000, reason: 'storage' }; }
}
