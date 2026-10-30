import { fileURLToPath } from 'node:url';
import { loadRegistry } from './lib/source-registry.mjs';

const hostRoot = fileURLToPath(new URL('./', import.meta.url));

// Loaded by the maintained core integration for both the CLI dev and build paths.
export default await loadRegistry(hostRoot, {
  mode: process.env.OPENSLIDE_SOURCE_MODE === 'staged' ? 'staged' : 'local',
});
