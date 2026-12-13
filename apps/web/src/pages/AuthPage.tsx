import { useEffect } from "react";
import { Navigate } from "react-router-dom";
import { AuthForm } from "../components/AuthForm";
import { AuthLayout } from "../components/AuthLayout";
import { useAuthStore } from "../state/auth.store";

export function AuthPage({ mode }: { mode: "login" | "register" }) {
  const status = useAuthStore((state) => state.status);
  const user = useAuthStore((state) => state.user);
  const clearError = useAuthStore((state) => state.clearError);

  useEffect(() => {
    clearError();
  }, [mode, clearError]);

  if (status === "AUTHENTICATED" && user) {
    return <Navigate to="/workspace" replace />;
  }
  return <AuthLayout mode={mode}><AuthForm mode={mode} /></AuthLayout>;
}
