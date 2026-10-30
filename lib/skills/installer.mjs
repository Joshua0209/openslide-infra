import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { resolveAgentHome } from './omp-home.mjs';
import { resolveCoreLockProvenance } from './lockfile.mjs';
import { installSkillPlan } from './transaction.mjs';
import { compareDiskTree, compareManifestFiles, entryDigest, fileHashes, hashTree, hashTreeHashes, isMissing, readDiskTree } from './tree.mjs';

export const OFFICIAL_SKILLS = Object.freeze([
  'create-slide',
  'slide-authoring',
  'apply-comments',
  'create-theme',
  'current-slide',
]);
export const MANIFEST_NAME = '.open-slide-skills-manifest.json';
const MANAGED_BY = 'openslide-infra/scripts/skills.mjs';
const ROUTING_START = '<!-- open-slide managed routing amendment: start -->';
const ROUTING_END = '<!-- open-slide managed routing amendment: end -->';
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function lexicalCompare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort(lexicalCompare).map(key => [key, stableValue(value[key])]));
  }
  return value;
}

function sameJson(left, right) {
  return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}


async function readSourceTree(root, label) {
  const tree = await readDiskTree(root);
  if (!tree.exists || tree.rootIssue) throw new Error(`${label} is missing or is not a real directory: ${root}`);
  for (const [relativePath, content] of tree.files) {
    if (content.kind !== 'directory' && !Buffer.isBuffer(content)) {
      throw new Error(`${label} contains a symbolic link or special file: ${relativePath}`);
    }
  }
  return new Map(tree.files);
}

async function readRoutingAmendments(hostRoot) {
  const routingRoot = path.join(hostRoot, 'skills', 'amendments');
  const files = await readSourceTree(routingRoot, 'Skill routing amendments');
  const expectedNames = ['REVISION', ...OFFICIAL_SKILLS.map(name => `${name}.md`)];
  const actualNames = [...files.keys()].sort(lexicalCompare);
  if (!sameJson(actualNames, expectedNames.slice().sort(lexicalCompare))) {
    throw new Error(`Routing amendment directory must contain exactly: ${expectedNames.join(', ')}.`);
  }

  const revisionText = UTF8.decode(files.get('REVISION')).trim();
  if (!/^[1-9]\d*$/.test(revisionText)) throw new Error('skills/amendments/REVISION must contain a positive integer.');
  const amendments = new Map();
  for (const name of OFFICIAL_SKILLS) {
    amendments.set(name, UTF8.decode(files.get(`${name}.md`)).trimEnd());
  }
  return {
    revision: Number(revisionText),
    integrity: hashTree(files),
    files,
    amendments,
  };
}

async function loadOfficialSkillTrees(skillRoot, routing) {
  const sourceTrees = new Map();
  const generatedTrees = new Map();
  const sourceHasher = new Map();

  for (const name of OFFICIAL_SKILLS) {
    const sourceRoot = await realpath(path.join(skillRoot, name));
    if (!within(skillRoot, sourceRoot)) throw new Error(`Upstream skill ${name} escapes the installed skills directory.`);
    const sourceFiles = await readSourceTree(sourceRoot, `Upstream skill ${name}`);
    const skillEntry = sourceFiles.get('SKILL.md');
    if (!skillEntry) throw new Error(`Upstream skill ${name} has no SKILL.md.`);
    const sourceText = UTF8.decode(skillEntry);
    if (sourceText.includes(ROUTING_START) || sourceText.includes(ROUTING_END)) {
      throw new Error(`Upstream skill ${name} already contains the managed routing marker.`);
    }
    const amendment = routing.amendments.get(name);
    const composed = `${sourceText}${sourceText.endsWith('\n') ? '\n' : '\n\n'}${ROUTING_START}\n${amendment}\n${ROUTING_END}\n`;
    const generatedFiles = new Map(sourceFiles);
    generatedFiles.set('SKILL.md', Buffer.from(composed));
    sourceTrees.set(name, sourceFiles);
    generatedTrees.set(name, generatedFiles);
    for (const [relativePath, content] of sourceFiles) sourceHasher.set(`${name}/${relativePath}`, content);
  }
  return { sourceTrees, generatedTrees, sourceIntegrity: hashTree(sourceHasher) };
}

function createManifest(core, routing, sourceTrees, generatedTrees) {
  const skills = Object.fromEntries(OFFICIAL_SKILLS.map(name => [name, {
    sourceIntegrity: hashTree(sourceTrees.get(name)),
    installedIntegrity: hashTree(generatedTrees.get(name)),
    files: fileHashes(generatedTrees.get(name)),
  }]));
  return { schemaVersion: 1, managedBy: MANAGED_BY, core, routing, skills };
}
async function buildPlan(hostRoot) {
  const absoluteHost = path.resolve(hostRoot);
  const packageLink = path.join(absoluteHost, 'node_modules', '@open-slide', 'core');
  const packageRoot = await realpath(packageLink);
  const skillRoot = await realpath(path.join(packageRoot, 'skills'));
  if (!within(packageRoot, skillRoot)) throw new Error('Installed core skills path escapes its package directory.');

  const corePackage = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  if (corePackage.name !== '@open-slide/core' || typeof corePackage.version !== 'string') {
    throw new Error('The installed core package metadata is invalid.');
  }
  const lockfileText = await readFile(path.join(absoluteHost, 'pnpm-lock.yaml'), 'utf8');
  const lock = resolveCoreLockProvenance(lockfileText, corePackage.version, packageRoot);
  const routingFiles = await readRoutingAmendments(absoluteHost);
  const source = await loadOfficialSkillTrees(skillRoot, routingFiles);
  const core = {
    name: '@open-slide/core',
    version: corePackage.version,
    lockResolutionIntegrity: lock.resolutionIntegrity,
    patchHash: lock.patchHash,
    sourceIntegrity: source.sourceIntegrity,
  };
  const routing = { revision: routingFiles.revision, integrity: routingFiles.integrity };
  const manifest = createManifest(core, routing, source.sourceTrees, source.generatedTrees);
  return { hostRoot: absoluteHost, core, routing, generatedTrees: source.generatedTrees, manifest };
}

function validManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.schemaVersion !== 1 || value.managedBy !== MANAGED_BY) return false;
  const hashPattern = /^sha256:[a-f0-9]{64}$/;
  if (!value.core || typeof value.core !== 'object' || typeof value.core.version !== 'string' ||
    typeof value.core.lockResolutionIntegrity !== 'string' || !hashPattern.test(value.core.sourceIntegrity) ||
    (value.core.patchHash !== null && !/^[a-f0-9]{64}$/.test(value.core.patchHash))) return false;
  if (!value.routing || !Number.isInteger(value.routing.revision) || !hashPattern.test(value.routing.integrity)) return false;
  if (!value.skills || typeof value.skills !== 'object' || Array.isArray(value.skills)) return false;
  const names = Object.keys(value.skills).sort(lexicalCompare);
  if (!sameJson(names, [...OFFICIAL_SKILLS].sort(lexicalCompare))) return false;
  return OFFICIAL_SKILLS.every(name => {
    const skill = value.skills[name];
    if (!skill || typeof skill !== 'object' || Array.isArray(skill) ||
      typeof skill.sourceIntegrity !== 'string' || !hashPattern.test(skill.sourceIntegrity) ||
      typeof skill.installedIntegrity !== 'string' || !hashPattern.test(skill.installedIntegrity) ||
      !skill.files || typeof skill.files !== 'object' || Array.isArray(skill.files)) return false;
    const validFiles = Object.entries(skill.files).every(([relativePath, digest]) =>
      typeof relativePath === 'string' && !relativePath.startsWith('/') &&
      !relativePath.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\')) &&
      (digest === 'directory' || hashPattern.test(digest)),
    );
    return validFiles && hashTreeHashes(skill.files) === skill.installedIntegrity;
  });
}

async function inspectManifest(agentHome) {
  const manifestPath = path.join(agentHome, MANIFEST_NAME);
  let stat;
  try {
    stat = await lstat(manifestPath);
  } catch (error) {
    if (isMissing(error)) return { kind: 'missing', path: manifestPath };
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { kind: 'invalid', path: manifestPath, reason: 'manifest is not a regular file' };
  }
  try {
    const value = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (!validManifest(value)) return { kind: 'invalid', path: manifestPath, reason: 'manifest schema or ownership marker is invalid' };
    return { kind: 'valid', path: manifestPath, value };
  } catch (error) {
    return { kind: 'invalid', path: manifestPath, reason: `manifest cannot be parsed: ${error.message}` };
  }
}

async function inspectSkillsRoot(agentHome) {
  const root = path.join(agentHome, 'skills');
  let stat;
  try {
    stat = await lstat(root);
  } catch (error) {
    if (isMissing(error)) return { path: root, exists: false };
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`Refusing to follow a symlink for the OMP skills directory: ${root}`);
  if (!stat.isDirectory()) throw new Error(`OMP skills path is not a directory: ${root}`);
  return { path: root, exists: true };
}

async function resolveExistingAgentHome(agentHome) {
  const requested = path.resolve(agentHome);
  try {
    const canonical = await realpath(requested);
    const stat = await lstat(canonical);
    if (!stat.isDirectory()) return { path: canonical, exists: false, issue: 'agent home is not a directory' };
    return { path: canonical, exists: true };
  } catch (error) {
    if (isMissing(error)) return { path: requested, exists: false };
    throw error;
  }
}

async function ensureAgentHome(agentHome) {
  const requested = path.resolve(agentHome);
  try {
    await mkdir(requested, { recursive: true });
  } catch (error) {
    throw new Error(`Cannot create the active OMP agent home ${requested}: ${error.message}`);
  }
  const canonical = await realpath(requested);
  const stat = await lstat(canonical);
  if (!stat.isDirectory()) throw new Error(`Active OMP agent home is not a directory: ${requested}`);
  return canonical;
}

function issueDiff(diff) {
  const sections = [];
  if (diff.rootIssue) sections.push(`invalid root (${diff.rootIssue})`);
  for (const [label, names] of [['missing', diff.missing], ['changed', diff.changed], ['extra', diff.extra]]) {
    if (names.length) sections.push(`${label}: ${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''}`);
  }
  return sections.join('; ') || 'content differs';
}
function treeMatches(expected, actual) {
  const diff = compareDiskTree(expected, actual);
  return actual.exists && !diff.rootIssue && !diff.missing.length && !diff.changed.length && !diff.extra.length;
}

async function checkPlan(plan, agentHome, { ifInstalled = false } = {}) {
  const issues = [];
  const home = await resolveExistingAgentHome(agentHome);
  if (!home.exists) {
    if (ifInstalled) return { agentHome: home.path, skipped: true, issues: [] };
    issues.push(home.issue ?? `active OMP agent home is missing: ${home.path}`);
    return { agentHome: home.path, issues };
  }

  const root = await inspectSkillsRoot(home.path);
  const ownership = await inspectManifest(home.path);
  if (ownership.kind === 'missing') {
    if (ifInstalled) {
      const hasNamedSkill = root.exists && (await Promise.all(
        OFFICIAL_SKILLS.map(name => readDiskTree(path.join(root.path, name))),
      )).some(tree => tree.exists);
      if (!hasNamedSkill) return { agentHome: home.path, skipped: true, issues: [] };
    }
    issues.push(`ownership manifest is missing: ${ownership.path}`);
    return { agentHome: home.path, issues };
  }
  if (ownership.kind === 'invalid') {
    issues.push(`${ownership.reason}: ${ownership.path}`);
    return { agentHome: home.path, issues };
  }
  if (!sameJson(ownership.value.core, plan.core)) issues.push('installed core version or upstream source provenance is stale.');
  if (!sameJson(ownership.value.routing, plan.routing)) issues.push('installed routing amendments are stale.');

  for (const name of OFFICIAL_SKILLS) {
    const target = path.join(root.path, name);
    const actual = await readDiskTree(target);
    const recorded = ownership.value.skills[name];
    if (!sameJson(recorded, plan.manifest.skills[name])) issues.push(`${name} ownership provenance is stale.`);
    if (!compareManifestFiles(recorded.files, actual)) {
      const mismatch = compareRecordedHashes(recorded.files, actual);
      issues.push(`${name} differs from its ownership manifest${mismatch ? ` (${mismatch})` : ''}.`);
    }
    const againstSource = compareDiskTree(plan.generatedTrees.get(name), actual);
    if (againstSource.rootIssue || againstSource.missing.length || againstSource.changed.length || againstSource.extra.length) {
      issues.push(`${name} is not current with lockfile-resolved core and routing revision ${plan.routing.revision} (${issueDiff(againstSource)}).`);
    }
  }
  return { agentHome: home.path, coreVersion: plan.core.version, routingRevision: plan.routing.revision, issues };
}

function compareRecordedHashes(recordedFiles, actualTree) {
  const actual = new Map(actualTree.files);
  const missing = Object.keys(recordedFiles).filter(name => !actual.has(name));
  const changed = Object.entries(recordedFiles).filter(([name, digest]) => {
    const content = actual.get(name);
    return content === undefined || entryDigest(content) !== digest;
  }).map(([name]) => name);
  const extra = [...actual.keys()].filter(name => !(name in recordedFiles));
  const parts = [];
  if (missing.length) parts.push(`missing ${missing.slice(0, 3).join(', ')}`);
  if (changed.length) parts.push(`changed ${[...new Set(changed)].slice(0, 3).join(', ')}`);
  if (extra.length) parts.push(`extra ${extra.slice(0, 3).join(', ')}`);
  if (actualTree.rootIssue) parts.push(actualTree.rootIssue);
  return parts.join('; ');
}

export async function checkSkills({ hostRoot, agentHome, env = process.env, profile, ifInstalled = false } = {}) {
  const plan = await buildPlan(hostRoot);
  const activeHome = agentHome ?? resolveAgentHome({ env, profile });
  return checkPlan(plan, activeHome, { ifInstalled });
}

export async function installSkills(
  { hostRoot, agentHome, env = process.env, profile, backup = false } = {},
  { afterStaging } = {},
) {
  const plan = await buildPlan(hostRoot);
  const activeHome = await ensureAgentHome(agentHome ?? resolveAgentHome({ env, profile }));
  return installSkillPlan({
    plan,
    agentHome: activeHome,
    backup,
    officialSkills: OFFICIAL_SKILLS,
    manifestName: MANIFEST_NAME,
    inspectManifest,
    inspectSkillsRoot,
    afterStaging,
  });
}
