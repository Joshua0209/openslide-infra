import path from 'node:path';
import { parseAllDocuments } from 'yaml';

const CORE_PACKAGE = '@open-slide/core';
const CORE_IMPORT_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const HEX_HASH_RE = /^[a-f0-9]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseLockDocuments(lockfile) {
  const documents = parseAllDocuments(lockfile, { uniqueKeys: true, prettyErrors: false });
  const errors = documents.flatMap(document => document.errors);
  if (errors.length) throw new Error(`pnpm-lock.yaml is invalid: ${errors[0].message}`);
  return documents.map(document => document.toJS());
}

function rootImporterSelection(document) {
  const importer = document?.importers?.['.'];
  if (!importer || typeof importer !== 'object' || Array.isArray(importer)) return null;
  const selections = [];
  for (const section of CORE_IMPORT_SECTIONS) {
    const dependencies = importer[section];
    if (dependencies === undefined) continue;
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
      throw new Error(`The root importer has an unsupported ${section} section.`);
    }
    if (Object.hasOwn(dependencies, CORE_PACKAGE)) {
      selections.push({ section, selection: dependencies[CORE_PACKAGE] });
    }
  }
  if (selections.length > 1) throw new Error(`The root importer selects ${CORE_PACKAGE} from multiple dependency sections.`);
  return selections[0] ?? null;
}

function parseImporterVersion(selection) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) || typeof selection.version !== 'string') {
    throw new Error(`The root importer has an unsupported ${CORE_PACKAGE} resolution.`);
  }
  const rawVersion = selection.version;
  const version = rawVersion.split('(', 1)[0];
  if (!SEMVER_RE.test(version)) throw new Error(`The root importer has an unsupported ${CORE_PACKAGE} version: ${rawVersion}.`);
  const patchTokens = [...rawVersion.matchAll(/patch_hash=([^()]+)/g)];
  if (rawVersion.includes('patch_hash=') && (patchTokens.length !== 1 || !HEX_HASH_RE.test(patchTokens[0][1]))) {
    throw new Error(`The root importer has unsupported patch identity metadata for ${CORE_PACKAGE}.`);
  }
  return { version, patchHash: patchTokens[0]?.[1] ?? null };
}

function patchHashFromMetadata(metadata, key) {
  if (typeof metadata === 'string') {
    if (!HEX_HASH_RE.test(metadata)) throw new Error(`Unsupported scalar patch metadata for ${key}.`);
    return metadata;
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error(`Unsupported patch metadata for ${key}.`);
  }
  const keys = Object.keys(metadata);
  if (keys.some(name => name !== 'hash' && name !== 'path') || !HEX_HASH_RE.test(metadata.hash)) {
    throw new Error(`Unsupported structured patch metadata for ${key}.`);
  }
  if (metadata.path !== undefined && (typeof metadata.path !== 'string' || !metadata.path)) {
    throw new Error(`Unsupported patch path metadata for ${key}.`);
  }
  return metadata.hash;
}

function selectedPatchHash(document, version, importerPatchHash) {
  const patched = document.patchedDependencies;
  if (patched !== undefined && (!patched || typeof patched !== 'object' || Array.isArray(patched))) {
    throw new Error('pnpm-lock.yaml has an unsupported patchedDependencies section.');
  }
  const matching = Object.entries(patched ?? {}).filter(([key]) => key.startsWith(`${CORE_PACKAGE}@`));
  for (const [key] of matching) {
    const patchedVersion = key.slice(`${CORE_PACKAGE}@`.length);
    if (!SEMVER_RE.test(patchedVersion)) throw new Error(`Unsupported patchedDependencies key for ${CORE_PACKAGE}: ${key}.`);
  }
  const selectedKey = `${CORE_PACKAGE}@${version}`;
  const entry = matching.find(([key]) => key === selectedKey);
  if (!entry) {
    if (importerPatchHash) throw new Error(`The root importer selects a patch for ${CORE_PACKAGE} that patchedDependencies does not declare.`);
    return null;
  }
  const selectedHash = patchHashFromMetadata(entry[1], selectedKey);
  if (!importerPatchHash || selectedHash !== importerPatchHash) {
    throw new Error(`The root importer patch identity for ${CORE_PACKAGE} does not match patchedDependencies.`);
  }
  return selectedHash;
}
function verifyInstalledPatchIdentity(packageRoot, version, selectedPatchHash) {
  if (!packageRoot) return;
  const prefix = '@open-slide+core@';
  const descriptors = path.resolve(packageRoot).split(path.sep).filter(part => part.startsWith(prefix));
  if (!descriptors.length) {
    if (selectedPatchHash) throw new Error(`Cannot verify the selected ${CORE_PACKAGE} patch in the installed pnpm store path.`);
    return;
  }
  if (descriptors.length !== 1) throw new Error(`The installed ${CORE_PACKAGE} path has ambiguous pnpm package identities.`);
  const descriptor = descriptors[0].slice(prefix.length);
  const versionEnd = descriptor.indexOf('_');
  const installedVersion = versionEnd < 0 ? descriptor : descriptor.slice(0, versionEnd);
  if (installedVersion !== version) {
    throw new Error(`Installed pnpm store version ${installedVersion} does not match root importer resolution ${version}.`);
  }
  const patchMarker = '_patch_hash=';
  const patchIdentities = [...descriptor.matchAll(/_patch_hash=([a-f0-9]+)(?=_|$)/g)];
  let installedPatchPrefix = null;
  if (descriptor.includes(patchMarker)) {
    if (patchIdentities.length !== 1) {
      throw new Error(`The installed ${CORE_PACKAGE} path has unsupported patch identity metadata.`);
    }
    installedPatchPrefix = patchIdentities[0][1];
    if (installedPatchPrefix.length < 8 || installedPatchPrefix.length > 64) {
      throw new Error(`The installed ${CORE_PACKAGE} path has unsupported patch identity metadata.`);
    }
  }
  if (selectedPatchHash === null
    ? installedPatchPrefix !== null
    : !installedPatchPrefix || !selectedPatchHash.startsWith(installedPatchPrefix)) {
    throw new Error(`Installed ${CORE_PACKAGE} patch identity does not match the root importer.`);
  }
}


export function resolveCoreLockProvenance(lockfile, installedVersion, installedPackageRoot) {
  const documents = parseLockDocuments(lockfile);
  const candidates = documents.flatMap(document => {
    const selected = rootImporterSelection(document);
    return selected ? [{ document, ...selected }] : [];
  });
  if (candidates.length !== 1) {
    throw new Error(`Expected one project lock document whose root importer selects ${CORE_PACKAGE}; found ${candidates.length}.`);
  }

  const { document, selection } = candidates[0];
  const importer = parseImporterVersion(selection);
  if (importer.version !== installedVersion) {
    throw new Error(`Installed ${CORE_PACKAGE} ${installedVersion} does not match root importer resolution ${importer.version}.`);
  }

  const packageKey = `${CORE_PACKAGE}@${importer.version}`;
  const packageEntry = document.packages?.[packageKey];
  if (!packageEntry || typeof packageEntry !== 'object' || Array.isArray(packageEntry) ||
    typeof packageEntry.resolution?.integrity !== 'string') {
    throw new Error(`The project lock document has no registry resolution for ${packageKey}.`);
  }
  const patchHash = selectedPatchHash(document, importer.version, importer.patchHash);
  verifyInstalledPatchIdentity(installedPackageRoot, importer.version, patchHash);
  return { resolutionIntegrity: packageEntry.resolution.integrity, patchHash };
}
