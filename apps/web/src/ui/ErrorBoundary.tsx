// Contains a crash to its section (a page, the sign-in sheet, discussion, an owner post) instead of unmounting the app. Code that
// could not load because govhub was redeployed while the tab was open says so, with a Reload (trying again fetches the same missing
// file); anything else can be tried again.
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { errText } from '../lib/format.ts';
import { retryFailedImports } from '../lib/retryLazy.tsx';
import { failedImport, isStaleChunkError, reloadNow, STALE_TEXT } from '../lib/staleChunk.ts';

interface Props {
  what: string;
  children: ReactNode;
  /** A change (the page's path) clears a held error, so moving on shows the next thing instead of the old error. */
  resetKey?: string;
}

export class ErrorBoundary extends Component<Props, { error: unknown; key: string | undefined }> {
  override state = { error: null as unknown, key: this.props.resetKey };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  static getDerivedStateFromProps(p: Props, s: { error: unknown; key: string | undefined }) {
    return p.resetKey !== s.key ? { error: null, key: p.resetKey } : null;
  }
  retry = () => {
    retryFailedImports();
    this.setState({ error: null });
  };
  override componentDidCatch(error: unknown, _info: ErrorInfo) {
    failedImport(error);
  }
  override render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    if (isStaleChunkError(error)) {
      return (
        <div className="stale-box dh-notice dh-notice--warn" role="alert" data-testid={`${this.props.what.replace(/\W+/g, '-')}-error`}>
          <p>{STALE_TEXT}</p>
          <p className="small muted">A network problem can look the same: if Governance was not updated, try again instead.</p>
          <div className="form-actions">
            <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={reloadNow}>
              Reload
            </button>
            <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-quiet dh-btn--quiet" onClick={this.retry}>
              Try again
            </button>
          </div>
        </div>
      );
    }
    return (
      <p className="error" role="alert">
        The {this.props.what} could not be shown ({errText(error)}).{' '}
        <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={this.retry}>
          Try again
        </button>
      </p>
    );
  }
}
