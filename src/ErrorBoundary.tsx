import { Component, type ReactNode } from 'react';
import { HeartHandshake, RefreshCw } from 'lucide-react';

export default class ErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (!this.state.hasError) return this.props.children;

    return (
      <main className="app-error">
        <div className="brand">
          <span className="mark">
            <HeartHandshake size={20} aria-hidden="true" />
          </span>
          <strong>AidTrace</strong>
        </div>
        <div role="alert">
          <h1>We couldn’t display this page</h1>
          <p>Reload to try again. Unsaved changes may be lost.</p>
        </div>
        <button type="button" className="button primary" onClick={() => window.location.reload()}>
          <RefreshCw size={16} aria-hidden="true" />
          Reload page
        </button>
      </main>
    );
  }
}
