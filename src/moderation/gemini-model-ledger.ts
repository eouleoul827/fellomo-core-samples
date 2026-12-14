/** Experimental bounded model ledger. A persistent document is explicitly
 * bootstrapped; a missing/evicted key never grants a fresh quota epoch. */
export interface GeminiModelLedgerV2 { version: 2; epoch: string; maxRecords: number }
export const GEMINI_MODEL_LEDGER_V2_PREFIX = 'gemini:capacity:v2:scope:';

/** Validate every record and the independent stored count/token summaries before
 * any mutation. Work is hard bounded by maxRecords (at most 2048), not a claim
 * that scanning this document sustains 1000 provider dispatches per second.
 * Summaries detect accidental partial loss, not a consistently rolled-back valid
 * snapshot or coordinated edits to records and summaries. External durable epoch
 * attestation and transport/provider verification remain activation requirements. */
export const READ_GEMINI_MODEL_LEDGER_V2_LUA = `
local function readModelLedgerV2(key,epoch,signature,maxRecords)
  local kind=redis.call('TYPE',key).ok
  if kind=='none' then return nil,'state_missing' end
  if kind~='string' or redis.call('PTTL',key)~=-1 then return nil,'storage' end
  local raw=redis.call('GET',key)
  -- Refuse an oversized document before decoding; valid documents are bounded.
  if not raw or #raw>maxRecords*512+2048 then return nil,'storage' end
  local ok,s=pcall(cjson.decode,raw)
  if not ok or type(s)~='table' or s.version~=2 or s.epoch~=epoch or type(s.records)~='table'
    or type(s.count)~='number' or s.count~=math.floor(s.count) or s.count<0 or s.count>maxRecords
    or type(s.tokens)~='number' or s.tokens~=math.floor(s.tokens) or s.tokens<0 or s.tokens>maxRecords*1000000000
    then return nil,'state_missing' end
  if s.signature~=signature then return nil,'profile_changed' end
  local count=0; local tokens=0
  local function integer(n,lo,hi) return type(n)=='number' and n==math.floor(n) and n>=lo and n<=hi end
  for token,e in pairs(s.records) do
    count=count+1
    if count>maxRecords or type(token)~='string' or #token~=36 or not string.match(token,'^[a-f0-9-]+$')
      or type(e)~='table' or not integer(e.at,1,9007199254740991-200000)
      or not integer(e.tokens,0,1000000000) or type(e.background)~='boolean' or type(e.released)~='boolean'
      or not integer(e.untilMs,e.at,e.at+120000) or not integer(e.sendNotAfter,e.at,e.at+30000)
      or not integer(e.quotaUntilMs,e.sendNotAfter+60000,e.sendNotAfter+60000)
      then return nil,'storage' end
    tokens=tokens+e.tokens
  end
  if count~=s.count or tokens~=s.tokens then return nil,'state_missing' end
  return s,nil
end
`;
