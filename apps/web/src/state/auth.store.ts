import { create } from "zustand";
import { ApiError, authApi, registerUnauthorizedHandler, type User } from "../api/client";

export type AuthStatus = "INITIALIZING" | "AUTHENTICATED" | "UNAUTHENTICATED" | "ERROR";

interface AuthState {
  status: AuthStatus;
  user: User | null;
  loading: boolean;
  initialized: boolean;
  error: string | null;
  sessionMessage: string | null;
  initialize: (options?: { force?: boolean }) => Promise<void>;
  login: (input: { email: string; password: string }) => Promise<void>;
  register: (input: { name: string; email: string; password: string }) => Promise<void>;
  logout: () => Promise<void>;
  handleUnauthorized: (code?: string) => void;
  clearError: () => void;
  clearSessionMessage: () => void;
}

let inFlightInitialize: Promise<void> | null = null;
let inFlightAuthSubmit: Promise<void> | null = null;

const expiredSessionCodes = new Set(["TOKEN_EXPIRED", "INVALID_SESSION", "INVALID_TOKEN"]);

export const useAuthStore = create<AuthState>((set, get) => ({
  status: "INITIALIZING",
  user: null,
  loading: false,
  initialized: false,
  error: null,
  sessionMessage: null,

  initialize: async (options = {}) => {
    const currentStatus = get().status;
    if (!options.force && (currentStatus === "AUTHENTICATED" || currentStatus === "UNAUTHENTICATED")) {
      return;
    }
    if (inFlightInitialize) {
      return inFlightInitialize;
    }

    if (options.force) {
      set({ status: "INITIALIZING", initialized: false, error: null });
    }

    inFlightInitialize = (async () => {
      try {
        const session = await authApi.session();
        if (session.authenticated && session.user) {
          set({
            status: "AUTHENTICATED",
            user: session.user,
            initialized: true,
            error: null,
            sessionMessage: null
          });
          return;
        }
        const isExpiredOrInvalid = session.code ? expiredSessionCodes.has(session.code) : false;
        set({
          status: "UNAUTHENTICATED",
          user: null,
          initialized: true,
          error: null,
          sessionMessage: isExpiredOrInvalid
            ? "Your session expired or is no longer valid. Please sign in again."
            : null
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          const isExpiredOrInvalid = error.code ? expiredSessionCodes.has(error.code) : false;
          set({
            status: "UNAUTHENTICATED",
            user: null,
            initialized: true,
            error: null,
            sessionMessage: isExpiredOrInvalid
              ? "Your session expired or is no longer valid. Please sign in again."
              : null
          });
          return;
        }
        set({
          status: "ERROR",
          user: null,
          initialized: true,
          error: error instanceof Error ? error.message : "Unable to verify your session"
        });
      } finally {
        inFlightInitialize = null;
      }
    })();

    return inFlightInitialize;
  },

  login: async (input) => {
    if (inFlightAuthSubmit) return inFlightAuthSubmit;
    set({ loading: true, error: null, sessionMessage: null });
    const run = (async () => {
      try {
        const user = await authApi.login({
          email: input.email.trim().toLowerCase(),
          password: input.password
        });
        set({
          status: "AUTHENTICATED",
          user,
          initialized: true,
          loading: false,
          error: null,
          sessionMessage: null
        });
      } catch (error) {
        set({
          loading: false,
          error: error instanceof Error ? error.message : "Sign in failed"
        });
        throw error;
      } finally {
        inFlightAuthSubmit = null;
      }
    })();
    inFlightAuthSubmit = run;
    return run;
  },

  register: async (input) => {
    if (inFlightAuthSubmit) return inFlightAuthSubmit;
    set({ loading: true, error: null, sessionMessage: null });
    const run = (async () => {
      try {
        const user = await authApi.register({
          name: input.name.trim(),
          email: input.email.trim().toLowerCase(),
          password: input.password
        });
        set({
          status: "AUTHENTICATED",
          user,
          initialized: true,
          loading: false,
          error: null,
          sessionMessage: null
        });
      } catch (error) {
        set({
          loading: false,
          error: error instanceof Error ? error.message : "Registration failed"
        });
        throw error;
      } finally {
        inFlightAuthSubmit = null;
      }
    })();
    inFlightAuthSubmit = run;
    return run;
  },

  logout: async () => {
    set({ loading: true, error: null });
    try {
      await authApi.logout();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        set({ loading: false, error: error instanceof Error ? error.message : "Sign out failed" });
        throw error;
      }
    }
    set({
      status: "UNAUTHENTICATED",
      user: null,
      initialized: true,
      loading: false,
      error: null,
      sessionMessage: null
    });
  },

  handleUnauthorized: (code?: string) => {
    const current = get();
    if (current.status === "UNAUTHENTICATED" && current.user === null) return;
    set({
      status: "UNAUTHENTICATED",
      user: null,
      initialized: true,
      loading: false,
      error: null,
      sessionMessage: code && expiredSessionCodes.has(code)
        ? "Your session expired. Please sign in again."
        : "Please sign in to continue."
    });
  },

  clearError: () => set({ error: null }),
  clearSessionMessage: () => set({ sessionMessage: null })
}));

registerUnauthorizedHandler((code) => {
  useAuthStore.getState().handleUnauthorized(code);
});
