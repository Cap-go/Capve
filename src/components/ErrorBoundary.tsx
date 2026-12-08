import { Component, type ReactNode } from "react";

type Props = { children: ReactNode; compact?: boolean };
type State = { failed: boolean };

/** Keeps a render error from blanking the page. The assistant has its own boundary. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error(error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={this.props.compact ? "assistant-error" : "app-frame"} role="alert">
        <div className={this.props.compact ? "assistant-error-card" : "app-loading"}>
          <div className="card space-y-3 p-6 text-center">
            {this.props.compact ? (
              <p className="text-base font-semibold">Something went wrong</p>
            ) : (
              <h1 className="text-xl font-semibold">Something went wrong</h1>
            )}
            <button className="btn btn-primary" type="button" onClick={() => globalThis.location.reload()}>
              Reload
            </button>
          </div>
        </div>
      </div>
    );
  }
}
