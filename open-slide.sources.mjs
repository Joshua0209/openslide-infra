import { fileURLToPath } from 'node:url';
import { loadRegistry } from './lib/source-registry.mjs';
import { createHostAgent } from './lib/agent/adapter.mjs';

const hostRoot = fileURLToPath(new URL('./', import.meta.url));

// Loaded by the maintained core integration for both the CLI dev and build paths.
const sources = await loadRegistry(hostRoot, {
  mode: process.env.OPENSLIDE_SOURCE_MODE === 'staged' ? 'staged' : 'local',
});

export default sources;
export const agent = createHostAgent(hostRoot, sources);
