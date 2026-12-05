import { expect, it } from 'vitest';
import { keptSearch } from './Link.tsx';
it('keeps masternode context with the network across proposal views', () => {
  const mn = 'd353cdcae53071401345c38ab482935cb62442be2174a1d3210ca356c9017eff';
  const search = new URLSearchParams(keptSearch(`?network=mainnet&mn=${mn}&q=old-search`));
  expect(search.get('network')).toBe('mainnet');
  expect(search.get('mn')).toBe(mn);
  expect(search.has('q')).toBe(false);
});

it('every internal link goes through this Link, so none drops the network', () => {
  const sources = import.meta.glob(['../**/*.tsx', '!../**/*.test.tsx', '!./Link.tsx'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
  const plain = Object.entries(sources)
    .filter(([, text]) => /import\s*\{[^}]*\b(Link|NavLink)\b[^}]*\}\s*from\s*'react-router-dom'/.test(text))
    .map(([file]) => file);
  expect(Object.keys(sources).length).toBeGreaterThan(50);
  expect(plain).toEqual([]);
});
