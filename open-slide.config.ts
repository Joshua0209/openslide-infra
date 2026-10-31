import type { OpenSlideConfig } from '@open-slide/core';

const config: OpenSlideConfig = {
  slidesDir: 'slides',
  // OMP RPC is provided by the owner-aware host adapter in open-slide.sources.mjs.
  agent: { enabled: true },
};

export default config;
