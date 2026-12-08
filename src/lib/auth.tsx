import { logoutSession } from "./logout";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, sessionUnreachable, sessionUserAfterMe, setRequestAccount, type User } from "./api";

type AuthState = {
  user: User | null;
  loading: boolean;
  /** GET /api/auth/me failed with a 5xx or a network error, including on the first load. */
  unreachable: boolean;
  refresh: () => Promise<void>;
  setUser: (user: User | null) => void;
  logout: () => Promise<void>;
  logoutAll: () => Promise<void>;
};

const AuthContext = createContext<AuthState | null>(null);

const ME_TRIES = 3;
const ME_RETRY_MS = 2000;

function httpStatus(err: unknown): number {
  if (typeof err === "object" && err !== null && "status" in err && typeof err.status === "number") return err.status;
  return 0;
}

function pause(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, updateUser] = useState<User | null>(null);
  const userRef = useRef<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [unreachable, setUnreachable] = useState(false);
  const refreshing = useRef<Promise<void> | null>(null);

  const applyUser = useCallback((next: User | null) => {
    userRef.current = next;
    setRequestAccount(next?.account_id ?? null);
    updateUser(next);
  }, []);

  const refresh = useCallback(() => {
    if (refreshing.current) return refreshing.current;
    const run = (async () => {
      for (let attempt = 0; attempt < ME_TRIES; attempt++) {
        try {
          const { user: next } = await api.me();
          setUnreachable(false);
          applyUser(sessionUserAfterMe(userRef.current, null, next));
          return;
        } catch (err) {
          const status = httpStatus(err);
          if (!sessionUnreachable(status)) {
            setUnreachable(false);
            applyUser(null);
            return;
          }
          if (attempt < ME_TRIES - 1) await pause(250 * (attempt + 1));
        }
      }
      setUnreachable(true);
    })();
    refreshing.current = run;
    return run.finally(() => {
      if (refreshing.current === run) refreshing.current = null;
    });
  }, [applyUser]);

  const logout = async () => {
    await logoutSession(user?.id, "current").catch(() => undefined);
    setUnreachable(false);
    applyUser(null);
  };

  const logoutAll = async () => {
    await logoutSession(user?.id, "all");
    setUnreachable(false);
    applyUser(null);
  };

  useEffect(() => {
    let cancelled = false;
    refresh().finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  useEffect(() => {
    if (!unreachable) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, ME_RETRY_MS);
    return () => window.clearInterval(timer);
  }, [unreachable, refresh]);

  return (
    <AuthContext.Provider value={{ user, loading, unreachable, refresh, setUser: applyUser, logout, logoutAll }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth requires AuthProvider");
  return ctx;
}
