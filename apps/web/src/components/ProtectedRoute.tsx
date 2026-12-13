import { Link, Navigate, Outlet } from "react-router-dom";
import { useAuthStore } from "../state/auth.store";

export function ProtectedRoute() {
  const { status, user, error, initialize } = useAuthStore();

  if (status === "INITIALIZING") {
    return (
      <main className="loading-screen" aria-label="Checking session">
        <span className="loading-orbit" />
      </main>
    );
  }

  if (status === "ERROR") {
    return (
      <main className="loading-screen" aria-label="Session verification error">
        <div className="auth-error-card" role="alert">
          <h2>Unable to verify your session</h2>
          <p>{error ?? "NEXUS could not reach the authentication service. Check database and API availability."}</p>
          <div className="auth-error-actions">
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                void initialize({ force: true });
              }}
            >
              Retry session check
            </button>
            <Link className="back-link" to="/login">Go to sign in →</Link>
          </div>
        </div>
      </main>
    );
  }

  return status === "AUTHENTICATED" && user ? <Outlet /> : <Navigate to="/login" replace />;
}
