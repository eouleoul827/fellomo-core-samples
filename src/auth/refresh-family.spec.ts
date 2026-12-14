import {
  FAMILY_TERMINAL_SECONDS,
  INSPECT_FAMILY_LUA,
  REFRESH_INDEX_PREFIX,
  REFRESH_REPLAY_SECONDS,
  REFRESH_SECONDS,
  REGISTER_FAMILY_LUA,
  REPLAY_FAMILY_LUA,
  REVOKE_ALL_FAMILIES_LUA,
  REVOKE_FAMILY_LUA,
  ROTATE_FAMILY_LUA,
} from './refresh-family';

describe('refresh-family Lua contracts', () => {
  it('fixes core session TTLs and 5-minute mobile replay grace window', () => {
    expect(REFRESH_INDEX_PREFIX).toBe('rtIndex:');
    expect(REFRESH_REPLAY_SECONDS).toBe(300);
    expect(REFRESH_SECONDS).toBe(365 * 86400);
    expect(FAMILY_TERMINAL_SECONDS).toBe(30 * 86400);
  });

  it('never issues Redis KEYS scans inside any refresh-family Lua script', () => {
    const scripts = [
      REGISTER_FAMILY_LUA,
      ROTATE_FAMILY_LUA,
      INSPECT_FAMILY_LUA,
      REVOKE_FAMILY_LUA,
      REPLAY_FAMILY_LUA,
      REVOKE_ALL_FAMILIES_LUA,
    ];
    for (const lua of scripts) {
      expect(lua).not.toMatch(/redis\.call\(\s*['"]KEYS['"]/i);
    }
  });

  it('validates stored key types and JSON schema before writing in rotation and replay scripts', () => {
    expect(ROTATE_FAMILY_LUA).toContain('STATE_UNAVAILABLE');
    expect(ROTATE_FAMILY_LUA).toContain('validEpoch');
    expect(REPLAY_FAMILY_LUA).toContain('STATE_UNAVAILABLE');
    expect(REPLAY_FAMILY_LUA).toContain('f.replay.untilAt');
    expect(REVOKE_ALL_FAMILIES_LUA).toContain('SMEMBERS');
  });
});
