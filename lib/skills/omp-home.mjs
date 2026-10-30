import os from 'node:os';
import path from 'node:path';

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

export function normalizeProfileName(profile) {
  const normalized = profile?.trim();
  if (!normalized || normalized === 'default') return undefined;
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.endsWith('.') ||
    !PROFILE_NAME_RE.test(normalized) ||
    WINDOWS_RESERVED_BASENAME_RE.test(normalized)
  ) {
    throw new Error(`Invalid OMP profile ${JSON.stringify(profile)}.`);
  }
  return normalized;
}

export function resolveAgentHome({ profile, env = process.env, home = os.homedir(), cwd = process.cwd() } = {}) {
  const selectedProfile = profile !== undefined
    ? normalizeProfileName(profile)
    : normalizeProfileName(env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE);
  const configRoot = path.join(home, env.PI_CONFIG_DIR || '.omp');

  if (selectedProfile) {
    return path.join(configRoot, 'profiles', selectedProfile, 'agent');
  }

  let inheritedPiProfile;
  try {
    inheritedPiProfile = normalizeProfileName(env.PI_PROFILE);
  } catch {
    inheritedPiProfile = undefined;
  }
  const profileDerivedAgentHome = inheritedPiProfile
    ? path.join(configRoot, 'profiles', inheritedPiProfile, 'agent')
    : undefined;
  if (env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR !== profileDerivedAgentHome) {
    return path.resolve(cwd, env.PI_CODING_AGENT_DIR);
  }
  return path.join(configRoot, 'agent');
}
