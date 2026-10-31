import { createOmpProvider } from './omp-provider.mjs';
import { prepareAgentTurn } from './workspace.mjs';

/** Host-only seam consumed by the maintained core patch. No process starts on import. */
export function createHostAgent(hostRoot, sources) {
  const provider = createOmpProvider({ hostRoot });
  return {
    providers: { omp: provider },
    async status() {
      return { enabled: true, packageManager: '', providers: [await provider.status()] };
    },
    prepareTurn(session, context, text) {
      return prepareAgentTurn(hostRoot, sources, session, context, text);
    },
  };
}
