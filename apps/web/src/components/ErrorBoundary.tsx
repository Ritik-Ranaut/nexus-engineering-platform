import { Component, type ErrorInfo, type ReactNode } from "react";
import { monitoringApi } from "../api/client";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || "An unexpected interface error occurred."
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    void monitoringApi.reportError({
      route: window.location.pathname,
      message: error.message || "React render error",
      stackSummary: info.componentStack ?? error.stack,
      severity: "critical",
      errorCode: "REACT_RENDER_ERROR"
    });
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="loading-screen" role="alert">
          <div className="auth-error-card">
            <span className="card-overline">RUNTIME RECOVERY</span>
            <h2>Interface encountered an unexpected error</h2>
            <p>{this.state.message}</p>
            <div className="auth-error-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => {
                  this.setState({ hasError: false, message: "" });
                  window.location.assign("/workspace");
                }}
              >
                Return to workspace
              </button>
              <button
                type="button"
                className="nx-btn-secondary"
                onClick={() => window.location.reload()}
              >
                Reload page
              </button>
            </div>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}
