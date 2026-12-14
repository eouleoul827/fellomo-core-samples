/** Refresh lineage lives in Redis, never in the public session DTO.
 * 2026-11-03 (F6/F15): live refresh records are enumerated through the per-user set
 * `rtIndex:{uid}` (jti members) instead of a global `KEYS refresh:{uid}:*` scan, which
 * blocked every Redis client for O(keyspace) on each login/security revoke. Every
 * script that creates or deletes `refresh:{uid}:{jti}` keeps the set in step; members
 * whose record expired are pruned on read. Records written before this index existed
 * are added by `scripts/backfill-refresh-index.ts` (run at deploy and once after). */
export const REFRESH_INDEX_PREFIX = 'rtIndex:';
export const REFRESH_SECONDS = 365 * 86400;
export const REFRESH_REDIS_SECONDS = REFRESH_SECONDS + 300;
export const FAMILY_TERMINAL_SECONDS = 30 * 86400;
/** Availability bound, not an extension of a predecessor's signed lifetime. */
export const REFRESH_RECOVERY_SECONDS = 30 * 86400;
export const REFRESH_REPLAY_SECONDS = 5 * 60;
export const RESTRICTED_ACCESS_SECONDS = 30 * 60;

/** Default is the fixed behavior. bridge is only for a deliberately coordinated mixed-version rollout. */
export function refreshSessionMode(): 'enforce' | 'bridge' {
  const mode = process.env.REFRESH_SESSION_MODE ?? 'enforce';
  if (mode !== 'enforce' && mode !== 'bridge') throw new Error('Invalid REFRESH_SESSION_MODE');
  return mode;
}

// Lua is serialized, not rollback-capable. Validate every read/collision before writes.
// Family activation/head movement is the final write; terminal state precedes DEL.
const HELPERS = `
local now = tonumber(redis.call('TIME')[1])
local uid = ARGV[1]
local prefix = 'refresh:' .. uid .. ':'
local fp = 'rtFamily:' .. uid .. ':'
local function read(key)
  local kind = redis.call('TYPE',key).ok
  if kind ~= 'none' and kind ~= 'string' then return nil, 'STATE_UNAVAILABLE' end
  return redis.call('GET',key), nil
end
local function json(raw)
  if not raw then return nil end
  local ok,v=pcall(cjson.decode,raw)
  if ok and type(v)=='table' then return v end
  return nil
end
local function validId(id)
  return type(id)=='string' and #id==36 and string.match(id,'^[%x%-]+$')~=nil
end
-- Redis scripts do not roll back. Bound every expiry before the first mutation,
-- including corrupt numeric values that cjson accepts (e.g. 1e300).
local function validEpoch(value)
  return type(value)=='number' and value>0 and value==math.floor(value) and
    value<=now+${REFRESH_REDIS_SECONDS}+86400
end
local function family(sid)
  local raw,err=read(fp..sid)
  if err then return nil,err end
  if not raw then return nil,nil end
  local f=json(raw)
  if not f or f.v~=1 or not validEpoch(f.maxExp) or
    (f.state~='active' and f.state~='logout' and f.state~='evicted' and f.state~='security') or
    (f.state=='active' and not validId(f.head)) or
    (f.legacyProofExp~=nil and not validEpoch(f.legacyProofExp)) or
    (f.replay~=nil and (type(f.replay)~='table' or not validId(f.replay.from) or
      not validId(f.replay.to) or not validEpoch(f.replay.untilAt) or
      not validEpoch(f.replay.proofExp) or f.replay.untilAt>f.replay.proofExp)) then return nil,'STATE_UNAVAILABLE' end
  return f,nil
end
local ix = 'rtIndex:' .. uid
-- Live record keys of this user. Pruning an expired member is idempotent cleanup,
-- not session state, so it may precede a later validation failure.
local function liveKeys()
  local kind = redis.call('TYPE',ix).ok
  if kind ~= 'none' and kind ~= 'set' then return nil, 'STATE_UNAVAILABLE' end
  local keys = {}
  for _,member in ipairs(redis.call('SMEMBERS',ix)) do
    if validId(member) and redis.call('EXISTS',prefix..member)==1 then table.insert(keys,prefix..member)
    else redis.call('SREM',ix,member) end
  end
  table.sort(keys)
  return keys, nil
end
local function indexAdd(jti)
  redis.call('SADD',ix,jti);redis.call('EXPIRE',ix,${REFRESH_REDIS_SECONDS})
end
local function indexRemove(jti) redis.call('SREM',ix,jti) end
local bix='rtBannedIndex:'..uid
local bp='rtBanned:'..uid..':'
local function restrictedGrants()
  local kind=redis.call('TYPE',bix).ok
  if kind~='none' and kind~='set' then return nil,'STATE_UNAVAILABLE' end
  local grants={}
  for _,jti in ipairs(redis.call('SMEMBERS',bix)) do
    if not validId(jti) then return nil,'STATE_UNAVAILABLE' end
    local raw,e=read(bp..jti);if e then return nil,e end
    if raw then
      local g=json(raw)
      if not g or not validId(g.sid) or not validEpoch(g.untilAt) or
        (g.issuedAt~=nil and (not validEpoch(g.issuedAt) or not validEpoch(g.exp) or
          g.issuedAt>now or g.exp<=g.issuedAt or g.exp>g.untilAt or
          g.exp>g.issuedAt+${RESTRICTED_ACCESS_SECONDS})) then return nil,'STATE_UNAVAILABLE' end
      table.insert(grants,{jti=jti,g=g})
    end
  end
  return grants,nil
end
local function clearRestricted(grants,sid)
  for _,entry in ipairs(grants) do
    if not sid or entry.g.sid==sid then
      redis.call('DEL',bp..entry.jti);redis.call('SREM',bix,entry.jti)
    end
  end
end
local function writeFamily(sid,f,expiry)
  redis.call('SET',fp..sid,cjson.encode(f),'EX',math.max(1,math.ceil(expiry-now)))
end
local function terminal(sid,f,reason)
  if f.state~='active' then return end
  f.state=reason;f.head=cjson.null;f.terminalAt=now
  local expiry=math.min(f.maxExp+300,now+${FAMILY_TERMINAL_SECONDS})
  if f.legacyProofExp then expiry=math.max(expiry,f.legacyProofExp+300) end
  writeFamily(sid,f,expiry)
end
local function inspectRecord(key,expectedSid)
  local raw,err=read(key)
  if err then return nil,err end
  if not raw then return nil,nil end
  local rec=json(raw)
  if not rec or (expectedSid and rec.sid~=expectedSid) then return nil,'STATE_UNAVAILABLE' end
  return rec,nil
end
-- A live legacy source is the only authorization to bootstrap. Signed sid claims
-- never get this fallback when their metadata is missing.
local function resolve(proofJti,proofSid,proofExp,bootstrap)
  if proofSid~='' then
    local f,err=family(proofSid)
    return proofSid,f,err
  end
  local f,err=family(proofJti)
  if err or f then return proofJti,f,err end
  -- A pre-family legacy chain can bootstrap under a different jti. Preserve its
  -- family identity separately from the recoverable result, which is disposable.
  local alias,ae=read('rtLegacyFamily:'..proofJti)
  if ae then return nil,nil,ae end
  if alias then
    if not validId(alias) then return nil,nil,'STATE_UNAVAILABLE' end
    local af,afe=family(alias)
    return alias,af,afe
  end
  local current=proofJti
  local seen={}
  for hop=1,16 do
    if seen[current] then return nil,nil,'UNRESOLVED' end
    seen[current]=true
    local raw,e=read(prefix..current)
    if e then return nil,nil,e end
    if raw then
      local rec=json(raw)
      if rec and rec.sid then
        if not validId(rec.sid) then return nil,nil,'STATE_UNAVAILABLE' end
        local sf,se=family(rec.sid)
        return rec.sid,sf,se
      end
      if bootstrap then
        local ttl=redis.call('TTL',prefix..current)
        if ttl<=0 then return nil,nil,'STATE_UNAVAILABLE' end
        return current,{v=1,state='active',head=current,maxExp=now+ttl-300,
          legacyProofExp=proofExp},nil
      end
      return nil,nil,'UNRESOLVED'
    end
    local result,re=read('rtResult:'..current)
    if re then return nil,nil,re end
    local parsed=json(result)
    if parsed and parsed.sid then
      if not validId(parsed.sid) then return nil,nil,'STATE_UNAVAILABLE' end
      local sf,se=family(parsed.sid)
      return parsed.sid,sf,se
    end
    local successor=parsed and parsed.jti or result
    if not validId(successor) then
      successor,re=read('rtGrace:'..current)
      if re then return nil,nil,re end
    end
    if not validId(successor) then return nil,nil,'UNRESOLVED' end
    current=successor
  end
  return nil,nil,'UNRESOLVED'
end
`;

/** ARGV uid, record, jti, sid, exp, maxKeep. */
export const REGISTER_FAMILY_LUA = HELPERS + `
local grants,ge=restrictedGrants();if ge then return {ge} end
local record=json(ARGV[2]);local jti=ARGV[3];local sid=ARGV[4];local exp=tonumber(ARGV[5])
if not record or not validId(jti) or not validId(sid) or not validEpoch(exp) then return {'STATE_UNAVAILABLE'} end
local old,err=read(prefix..jti);if err then return {err} end
local f,fe=family(sid);if fe then return {fe} end
if old or f then return {'COLLISION'} end
local sessions={}
local live,le=liveKeys();if le then return {le} end
for _,key in ipairs(live) do
  local raw,e=read(key);if e then return {e} end
  if raw then
    local rec=json(raw);local sid=rec and rec.sid or nil;local sf=nil
    if sid then
      if not validId(sid) then return {'STATE_UNAVAILABLE'} end
      local e;sf,e=family(sid);if e then return {e} end
    end
    table.insert(sessions,{key=key,jti=string.sub(key,#prefix+1),sid=sid,f=sf,
      last=rec and rec.lastUsedAt or '',ttl=redis.call('TTL',key)})
  end
end
table.sort(sessions,function(a,b) return a.last<b.last end)
local removeCount=math.max(0,#sessions-(tonumber(ARGV[6])-1))
local evicted={}
clearRestricted(grants,nil)
for i=1,removeCount do
  local s=sessions[i]
  if s.sid and s.f and s.f.head==s.jti then terminal(s.sid,s.f,'evicted') end
  -- Legacy eviction metadata must cover the legacy proof's remaining lifetime.
  if not s.sid and s.ttl>0 then
    writeFamily(s.jti,{v=1,state='evicted',head=cjson.null,maxExp=now+s.ttl-300,
      legacyProofExp=now+s.ttl-300,terminalAt=now},now+s.ttl)
  end
  redis.call('SET','rtEvicted:'..s.jti,'1','EX',${FAMILY_TERMINAL_SECONDS})
  redis.call('DEL',s.key);indexRemove(s.jti);table.insert(evicted,s.key)
end
redis.call('SET',prefix..jti,ARGV[2],'EX',${REFRESH_REDIS_SECONDS})
indexAdd(jti)
writeFamily(sid,{v=1,state='active',head=jti,maxExp=exp,cv=record.cv},exp+300)
return {'CREATED',unpack(evicted)}
`;

/** ARGV uid, oldJti, signedSid|'', proofExp, expectedRecord, newJti, newRecord, result, newExp, mode. */
export const ROTATE_FAMILY_LUA = HELPERS + `
local oldJti=ARGV[2];local signedSid=ARGV[3]
if not validEpoch(tonumber(ARGV[4])) then return {'STATE_UNAVAILABLE'} end
local sid,f,err=resolve(oldJti,signedSid,tonumber(ARGV[4]),true)
if err and err~='UNRESOLVED' then return {err} end
if not f then return {signedSid~='' and 'INVALID_SESSION' or 'CAS_MISS'} end
if f.state~='active' then return {'TERMINAL',f.state} end
local raw,e=read(prefix..oldJti);if e then return {e} end
if raw~=ARGV[5] then return {'CAS_MISS'} end
local rec=json(raw)
if rec and rec.sid and rec.sid~=sid then return {'STATE_UNAVAILABLE'} end
if f.head~=oldJti then
  -- Only bridge mode tolerates an old writer dropping the signed sid/head update.
  local previous,pe=read(prefix..f.head);if pe then return {pe} end
  if ARGV[10]~='bridge' or previous then return {'STATE_UNAVAILABLE'} end
end
local newJti=ARGV[6];local nr=json(ARGV[7]);local result=json(ARGV[8]);local exp=tonumber(ARGV[9])
if not validId(newJti) or not nr or nr.sid~=sid or not result or result.sid~=sid or not validEpoch(exp) then return {'STATE_UNAVAILABLE'} end
if result.jti~=newJti or type(result.issuedAt)~='number' or result.issuedAt~=math.floor(result.issuedAt) or
  type(result.cv)~='number' or result.cv<0 or result.cv>9007199254740991 or result.cv~=math.floor(result.cv) or
  result.exp~=exp or exp~=result.issuedAt+${REFRESH_SECONDS} or not validEpoch(result.recoverUntil) or
  result.recoverUntil>result.issuedAt+${REFRESH_REPLAY_SECONDS} then return {'STATE_UNAVAILABLE'} end
local recoveryEnd=math.min(now+${REFRESH_REPLAY_SECONDS},tonumber(ARGV[4]),result.recoverUntil)
if recoveryEnd<=now then return {'RECOVERY_EXPIRED'} end
local collision,ce=read(prefix..newJti);if ce then return {ce} end
if collision then return {'COLLISION'} end
for _,k in ipairs({'rtGrace:'..oldJti,'rtResult:'..oldJti}) do local _,e=read(k);if e then return {e} end end
-- The family's reverse reference lets consumption remove the previous result
-- atomically without retaining an unbounded chain of recoverable credentials.
local parent=f.replay
if parent then
  if parent.to~=oldJti and ARGV[10]~='bridge' then return {'STATE_UNAVAILABLE'} end
  for _,k in ipairs({'rtGrace:'..parent.from,'rtResult:'..parent.from,'rtRecoveryExpired:'..parent.from}) do local _,e=read(k);if e then return {e} end end
end
local aliasKey='rtLegacyFamily:'..oldJti
if signedSid=='' and sid~=oldJti then
  local alias,ae=read(aliasKey);if ae then return {ae} end
  if alias and alias~=sid then return {'STATE_UNAVAILABLE'} end
end
if parent then
  redis.call('DEL','rtGrace:'..parent.from,'rtResult:'..parent.from)
  if parent.untilAt<=now and parent.proofExp>now then
    redis.call('SET','rtRecoveryExpired:'..parent.from,'1','EX',parent.proofExp+300-now)
  end
end
redis.call('DEL',prefix..oldJti);indexRemove(oldJti)
redis.call('SET',prefix..newJti,ARGV[7],'EX',${REFRESH_REDIS_SECONDS});indexAdd(newJti)
result.recoverUntil=recoveryEnd
redis.call('SET','rtGrace:'..oldJti,newJti,'EX',math.ceil(recoveryEnd-now))
redis.call('SET','rtResult:'..oldJti,cjson.encode(result),'EX',math.ceil(recoveryEnd-now))
if signedSid=='' and sid~=oldJti then
  redis.call('SET',aliasKey,sid,'EX',math.max(1,tonumber(ARGV[4])+300-now))
end
if signedSid=='' then f.legacyProofExp=math.max(f.legacyProofExp or 0,tonumber(ARGV[4])) end
f.replay={from=oldJti,to=newJti,untilAt=recoveryEnd,proofExp=tonumber(ARGV[4])}
f.head=newJti;f.maxExp=math.max(f.maxExp,exp);f.cv=nr.cv
writeFamily(sid,f,f.maxExp+300)
return {'ROTATED'}
`;

/** Read/resolve under one snapshot, including legacy bootstrap identity; performs no writes. */
export const INSPECT_FAMILY_LUA = HELPERS + `
local sid,f,err=resolve(ARGV[2],ARGV[3],tonumber(ARGV[4]),ARGV[5]=='bootstrap')
if err then return {err} end
if not f then return {'INVALID_SESSION'} end
return {'FOUND',sid,cjson.encode(f)}
`;

/** ARGV uid, proofJti, signedSid|'', exp, expectedAccessSid?|''. */
export const REVOKE_FAMILY_LUA = HELPERS + `
local grants,ge=restrictedGrants();if ge then return {ge} end
local sid,f,err=resolve(ARGV[2],ARGV[3],tonumber(ARGV[4]),true)
if err then return {err} end
if ARGV[5] and ARGV[5]~='' and sid~=ARGV[5] then return {'SESSION_MISMATCH'} end
if not f then
  if ARGV[3]~='' then clearRestricted(grants,sid);return {'ALREADY_INVALID'} end
  return {'UNRESOLVED'}
end
if f.state~='active' then clearRestricted(grants,sid);return {'ALREADY_TERMINAL',f.state} end
local raw,e=read(prefix..f.head);if e then return {e} end
local rec=json(raw)
if raw and rec and rec.sid and rec.sid~=sid then return {'STATE_UNAVAILABLE'} end
if raw and not rec and ARGV[3]~='' then return {'STATE_UNAVAILABLE'} end
local head=f.head;clearRestricted(grants,sid);terminal(sid,f,'logout');redis.call('DEL',prefix..head);indexRemove(head)
return {'REVOKED'}
`;

/** ARGV uid, proofJti, signedSid|'', proofExp. Never follows a replay chain to return the latest head. */
export const REPLAY_FAMILY_LUA = HELPERS + `
local sid,f,err=resolve(ARGV[2],ARGV[3],tonumber(ARGV[4]),false)
if err and err~='UNRESOLVED' then return {err} end
if f and f.state~='active' then return {'TERMINAL',f.state} end
if ARGV[3]~='' and not f then return {'INVALID_SESSION'} end
if f and f.replay and f.replay.from==ARGV[2] and f.replay.to==f.head and f.replay.untilAt<=now then
  return {'RECOVERY_EXPIRED'}
end
local raw,e=read('rtResult:'..ARGV[2]);if e then return {e} end
local result=json(raw)
local currentReplay=f and f.replay and f.replay.from==ARGV[2] and f.replay.to==f.head
-- New-format families must never fall back to legacy reissuance after a partial
-- read/write or corrupt result: legacy lacks the original signed RT timestamps.
if currentReplay then
  if not result or result.jti~=f.head or result.sid~=sid or
    type(result.issuedAt)~='number' or result.issuedAt~=math.floor(result.issuedAt) or
    type(result.exp)~='number' or result.exp~=result.issuedAt+${REFRESH_SECONDS} or result.exp<=now or
    type(result.cv)~='number' or result.cv<0 or result.cv>9007199254740991 or result.cv~=math.floor(result.cv) or
    result.recoverUntil~=f.replay.untilAt or f.replay.proofExp~=tonumber(ARGV[4]) or
    result.recoverUntil>result.issuedAt+${REFRESH_REPLAY_SECONDS} then return {'STATE_UNAVAILABLE'} end
end
if raw and not result and (not validId(raw) or (f and f.replay)) then return {'STATE_UNAVAILABLE'} end
if result and not validId(result.jti) then return {'STATE_UNAVAILABLE'} end
if result and validId(result.jti) then
  if result.recoverUntil and (type(result.recoverUntil)~='number' or result.recoverUntil<=now) then return {'RECOVERY_EXPIRED'} end
  local record,re=inspectRecord(prefix..result.jti,result.sid)
  if re then return {re} end
  if record then
    if result.sid then
      local sf,se=family(result.sid);if se then return {se} end
      if sf and sf.state~='active' then return {'TERMINAL',sf.state} end
      if not sf or sf.head~=result.jti then return {'INVALID_SESSION'} end
    end
    return {'REPLAY',cjson.encode(result)}
  end
end
local successor,ge=read('rtGrace:'..ARGV[2]);if ge then return {ge} end
if f and f.replay then successor=nil end
if validId(successor) then
  local rec,re=inspectRecord(prefix..successor,nil);if re then return {re} end
  if rec then
    if rec.sid then
      local sf,se=family(rec.sid);if se then return {se} end
      if sf and sf.state~='active' then return {'TERMINAL',sf.state} end
      if not sf or sf.head~=successor then return {'INVALID_SESSION'} end
    end
    return {'LEGACY_REPLAY',successor,rec.sid or ''}
  end
end
local ev,ee=read('rtEvicted:'..ARGV[2]);if ee then return {ee} end
if ev then return {'TERMINAL','evicted'} end
local expired,xe=read('rtRecoveryExpired:'..ARGV[2]);if xe then return {xe} end
if expired then return {'RECOVERY_EXPIRED'} end
if f and f.replay and f.replay.from==ARGV[2] and f.replay.to==f.head then return {'STATE_UNAVAILABLE'} end
return {'REUSED'}
`;

/** Revoke all live records + their metadata found through the per-user index. */
export const REVOKE_ALL_FAMILIES_LUA = HELPERS + `
local grants,ge=restrictedGrants();if ge then return redis.error_reply(ge) end
local sessions={}
local live,le=liveKeys();if le then return redis.error_reply(le) end
for _,key in ipairs(live) do
  local raw,e=read(key);if e then return redis.error_reply(e) end
  if raw then
    local rec=json(raw);local sid=rec and rec.sid or string.sub(key,#prefix+1)
    if not validId(sid) then return redis.error_reply('STATE_UNAVAILABLE') end
    local f,fe=family(sid);if fe then return redis.error_reply(fe) end
    if not f then
      local ttl=redis.call('TTL',key)
      if ttl<=0 then return redis.error_reply('STATE_UNAVAILABLE') end
      f={v=1,state='active',head=string.sub(key,#prefix+1),maxExp=now+ttl-300,
        legacyProofExp=not(rec and rec.sid) and now+ttl-300 or nil}
    end
    table.insert(sessions,{key=key,sid=sid,f=f})
  end
end
clearRestricted(grants,nil)
for _,s in ipairs(sessions) do
  terminal(s.sid,s.f,'security');redis.call('DEL',s.key);indexRemove(string.sub(s.key,#prefix+1))
end
return #sessions
`;

/** Ban atomically replaces only live heads with a non-renewable restricted exchange proof.
 * Existing/consumed/revoked RTs are never promoted. Repeating ban invalidation is idempotent. */
export const RESTRICT_ALL_FAMILIES_LUA = HELPERS + `
local grants,ge=restrictedGrants();if ge then return redis.error_reply(ge) end
local sessions={};local live,le=liveKeys();if le then return redis.error_reply(le) end
for _,key in ipairs(live) do
  local raw,e=read(key);if e then return redis.error_reply(e) end
  local rec=json(raw);local jti=string.sub(key,#prefix+1)
  local sid=rec and rec.sid or jti
  if not validId(sid) then return redis.error_reply('STATE_UNAVAILABLE') end
  local f,fe=family(sid);if fe then return redis.error_reply(fe) end
  if not f then
    if rec and rec.sid then return redis.error_reply('STATE_UNAVAILABLE') end
    local ttl=redis.call('TTL',key);if ttl<=300 then return redis.error_reply('STATE_UNAVAILABLE') end
    f={v=1,state='active',head=jti,maxExp=now+ttl-300,legacyProofExp=now+ttl-300}
  end
  local collision,ce=read(bp..jti);if ce or collision then return redis.error_reply('STATE_UNAVAILABLE') end
  table.insert(sessions,{key=key,jti=jti,sid=sid,f=f})
end
for _,s in ipairs(sessions) do
  if s.f.state=='active' and s.f.head==s.jti then
    local untilAt=math.min(s.f.maxExp,now+${REFRESH_RECOVERY_SECONDS})
    if untilAt>now then
      redis.call('SET',bp..s.jti,cjson.encode({sid=s.sid,untilAt=untilAt}),'EX',untilAt-now)
      redis.call('SADD',bix,s.jti);redis.call('EXPIRE',bix,${REFRESH_RECOVERY_SECONDS})
    end
    terminal(s.sid,s.f,'security')
  end
  redis.call('DEL',s.key);indexRemove(s.jti)
end
return #sessions
`;

/** ARGV uid, verified RT jti, signed sid|'', signed proof expiry. */
export const REDEEM_RESTRICTED_LUA = HELPERS + `
local grants,ge=restrictedGrants();if ge then return {ge} end
for _,entry in ipairs(grants) do
  if entry.jti==ARGV[2] then
    local g=entry.g
    if (ARGV[3]~='' and g.sid~=ARGV[3]) or g.untilAt<=now or tonumber(ARGV[4])<=now then return {'INVALID_SESSION'} end
    if not g.issuedAt then
      g.issuedAt=now;g.exp=math.min(now+${RESTRICTED_ACCESS_SECONDS},g.untilAt,tonumber(ARGV[4]))
      redis.call('SET',bp..entry.jti,cjson.encode(g),'EX',g.exp-now)
    end
    if g.exp<=now then return {'INVALID_SESSION'} end
    return {'RESTRICTED',g.sid,tostring(g.issuedAt),tostring(g.exp)}
  end
end
return {'INVALID_SESSION'}
`;

/** A restricted access token remains revocable after its original RT is removed. */
export const VALIDATE_RESTRICTED_LUA = HELPERS + `
local grants,ge=restrictedGrants();if ge then return {ge} end
for _,entry in ipairs(grants) do
  local g=entry.g
  if entry.jti==ARGV[2] and g.sid==ARGV[3] and g.issuedAt==tonumber(ARGV[4]) and
    g.exp==tonumber(ARGV[5]) and g.exp>now then return {'VALID'} end
end
return {'INVALID_SESSION'}
`;
