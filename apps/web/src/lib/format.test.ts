import { describe, expect, it } from 'vitest';
import { errText, externalPageHost, formatDash, formatDashAmount, formatDate, formatDuration, formatRelative, formatSigned, shortAddress, shortHash, urlHost } from './format.ts';

describe('formatDash', () => {
  it('formats duffs at a sensible precision', () => {
    expect(formatDash(100_000_000)).toBe('1 DASH');
    expect(formatDash(12_550_000_000)).toBe('125.5 DASH');
    expect(formatDash(483_200_000_000)).toBe('4,832 DASH');
    expect(formatDash(682_826_378_160)).toBe('6,828 DASH');
    expect(formatDashAmount(12_345)).toBe('0.00012345');
    expect(formatDashAmount(0)).toBe('0');
    expect(formatDashAmount(199_999_999)).toBe('2');
  });
});

describe('durations', () => {
  it('uses minutes, hours, then days', () => {
    expect(formatDuration(59)).toBe('1 min');
    expect(formatDuration(3600)).toBe('1 hour');
    expect(formatDuration(7 * 3600)).toBe('7 hours');
    expect(formatDuration(86400)).toBe('1 day');
    expect(formatDuration(6.24 * 86400)).toBe('6.2 days');
    expect(formatDuration(27.6 * 86400)).toBe('28 days');
  });
  it('relative wording', () => {
    expect(formatRelative(1000 + 2 * 86400, 1000)).toBe('in 2 days');
    expect(formatRelative(1000 - 3 * 3600, 1000)).toBe('3 hours ago');
  });
});

describe('misc', () => {
  it('signs with a real minus', () => {
    expect(formatSigned(54)).toBe('+54');
    expect(formatSigned(-120)).toBe('−120');
    expect(formatSigned(0)).toBe('0');
  });
  it('shortens addresses and hashes', () => {
    expect(shortAddress('XdWkmFKNosQvS1iPdof7SVme5Gd2GDsa62')).toBe('XdWkmF…sa62');
    expect(shortHash('a5465cdb6caf234cc9b8b776b1e3b60f319367504527e80a669bf41811419901')).toBe('a5465cdb…11419901');
  });
  it('dates in UTC', () => {
    expect(formatDate(1798946946, 'en-US', 'UTC')).toBe('Jan 3, 2027');
  });
  it('only http(s) URLs have a host', () => {
    expect(urlHost('https://www.dashcentral.org/p/x')).toBe('www.dashcentral.org');
    expect(urlHost('javascript:alert(1)')).toBeNull();
    expect(urlHost('not a url')).toBeNull();
  });
});

describe('D-055: errText', () => {
  it('reads the message of a WASM error object (not an Error; message is a prototype getter)', () => {
    class WasmSdkError {
      get message() {
        return 'Dapi client error: connection refused';
      }
      get code() {
        return -1;
      }
    }
    expect(String(new WasmSdkError())).toBe('[object Object]');
    expect(errText(new WasmSdkError())).toBe('Dapi client error: connection refused');
    expect(errText(new Error('boom'))).toBe('boom');
    expect(errText('plain')).toBe('plain');
    expect(errText({ message: 42 })).toBe('[object Object]');
    expect(errText(null)).toBe('null');
  });
});

describe('externalPageHost: the proposal\'s own outside page, never a link back here', () => {
  const gov = { hostname: 'gov.dashhq.org', base: '/' };
  const local = { hostname: 'localhost', base: '/' };
  it('a link to Governance itself is no outside page (the reported proposal, the preview, the first GitHub Pages address, this site)', () => {
    const reported = 'https://gov.dashhq.org/p/3se3Awm1ZUtig5zP9gxaS599HqkPuFHw7vBMVE3JbR3L/1-DSHSTL-FieldSales_EfficiencyEngine';
    expect(externalPageHost(reported, gov)).toBeNull();
    expect(externalPageHost(reported, local)).toBeNull();
    expect(externalPageHost(reported, null)).toBeNull();
    expect(externalPageHost('https://GOV.dashhq.org/p/x/y', null)).toBeNull();
    expect(externalPageHost('https://new-gov.dashhq.org/p/x/y', null)).toBeNull();
    expect(externalPageHost('https://pastapastapasta.github.io/govhub/p/x/y', null)).toBeNull();
    expect(externalPageHost('https://my-fork.example/p/x/y', { hostname: 'my-fork.example', base: '/' })).toBeNull();
  });
  it('a port or a trailing dot on our own host still leads here', () => {
    expect(externalPageHost('https://gov.dashhq.org:8443/p/x/y', null)).toBeNull();
    expect(externalPageHost('https://gov.dashhq.org./p/x/y', null)).toBeNull();
    expect(externalPageHost('https://pastapastapasta.github.io./govhub/p', null)).toBeNull();
    expect(externalPageHost('https://my-fork.example:8080/p/x', { hostname: 'my-fork.example', base: '/' })).toBeNull();
  });
  it('a copy served under a path only counts that path as its own', () => {
    const pages = { hostname: 'someone.github.io', base: '/govhub/' };
    expect(externalPageHost('https://someone.github.io/govhub/p/x/y', pages)).toBeNull();
    expect(externalPageHost('https://someone.github.io/govhub', pages)).toBeNull();
    expect(externalPageHost('https://someone.github.io/my-project/', pages)).toBe('someone.github.io');
  });
  it('no link, or one that isn\'t a web page, is no outside page', () => {
    expect(externalPageHost('', gov)).toBeNull();
    expect(externalPageHost('not a url', gov)).toBeNull();
    expect(externalPageHost('javascript:alert(1)', gov)).toBeNull();
  });
  it('a real outside page keeps its host', () => {
    expect(externalPageHost('https://www.dashcentral.org/p/OrchardPay', gov)).toBe('www.dashcentral.org');
    expect(externalPageHost('https://pastapastapasta.github.io/other-project/', gov)).toBe('pastapastapasta.github.io');
    expect(externalPageHost('https://pastapastapasta.github.io/govhubby/', gov)).toBe('pastapastapasta.github.io');
    expect(externalPageHost('https://forum.dash.org/t/x', gov)).toBe('forum.dash.org');
    expect(externalPageHost('https://gov.dashhq.org@evil.example/p', gov)).toBe('evil.example');
  });
});

describe('the DASH unit by network', () => {
  it('says tDASH for Testnet amounts and DASH again for Mainnet', async () => {
    const { formatDash } = await import('./format.ts');
    const { setDashUnit } = await import('./unit.ts');
    setDashUnit('testnet');
    expect(formatDash(150e8)).toBe('150 tDASH');
    setDashUnit('mainnet');
    expect(formatDash(150e8)).toBe('150 DASH');
  });
});
