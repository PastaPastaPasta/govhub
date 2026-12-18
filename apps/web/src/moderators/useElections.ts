import { useMemo } from 'react';
import { useApp } from '../app/context.tsx';
import { fixtureElections, liveElections, type ElectionSource } from './source.ts';

/** The moderator election source for the current profile and data mode. */
export function useElectionSource(): ElectionSource {
  const { mode, registry } = useApp();
  return useMemo(() => (mode === 'fixtures' ? fixtureElections() : liveElections(registry)), [mode, registry]);
}
