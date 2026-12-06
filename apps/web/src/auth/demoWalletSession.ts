// Fixture mode: which demo sign-ins came through the simulated Dash wallet, and the app key it granted (if it sent one). The real app
// keeps both on the auth session; a demo wallet sign-in is a fixture session, so they are remembered here, against that session object.
import type { AppKey } from '@govhub/auth';

const sessions = new WeakMap<object, { appKey?: AppKey }>();

export const markDemoWalletSession = (s: object, appKey?: AppKey): void => void sessions.set(s, appKey ? { appKey } : {});

export const demoWalletSessionOf = (s: object | null | undefined): { appKey?: AppKey } | null => (s ? (sessions.get(s) ?? null) : null);
