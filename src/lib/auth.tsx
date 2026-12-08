import { logoutSession } from "./logout";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, sessionUnreachable, sessionUserAfterMe, setRequestAccount, type User } from "./api";
import { invalidateAccountCache, readCachedUser, writeCachedUser } from "./cache";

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

function sameUser(a: User | null, b: User | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.email === b.email &&
    a.role === b.role &&
    a.account_id === b.account_id &&
    a.account_email === b.account_email &&
    Boolean(a.impersonating) === Boolean(b.impersonating) &&
    Boolean(a.is_platform_admin) === Boolean(b.is_platform_admin) &&
    Boolean(a.email_verified) === Boolean(b.email_verified)
  );
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // Hydrate synchronously from sessionStorage so reloads skip the sequential /api/auth/me waterfall;
  // /api/auth/me still runs immediately in the background to verify the session and role.
  const initialUser = useRef<User | null>(readCachedUser());
  const [user, updateUser] = useState<User | null>(() => {
    const cached = initialUser.current;
    if (cached) setRequestAccount(cached.account_id ?? cached.id);
    return cached;
  });
  const userRef = useRef<User | null>(initialUser.current);
  const [loading, setLoading] = useState(() => initialUser.current === null);
  const [unreachable, setUnreachable] = useState(false);
  const refreshing = useRef<Promise<void> | null>(null);

  const applyUser = useCallback((next: User | null) => {
    const prev = userRef.current;
    userRef.current = next;
    setRequestAccount(next?.account_id ?? next?.id ?? null);
    writeCachedUser(next);
    if (prev && (!next || (prev.account_id ?? prev.id) !== (next.account_id ?? next.id))) {
      invalidateAccountCache(prev.account_id ?? prev.id, "auth");
    }
    updateUser((current) => (sameUser(current, next) ? current : next));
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
    invalidateAccountCache(undefined, "auth");
    setUnreachable(false);
    applyUser(null);
  };

  const logoutAll = async () => {
    await logoutSession(user?.id, "all");
    invalidateAccountCache(undefined, "auth");
    setUnreachable(false);
    applyUser(null);
  };

  useEffect(() => {
    const onExpired = () => {
      setUnreachable(false);
      applyUser(null);
    };
    window.addEventListener("capve:auth-expired", onExpired);
    return () => window.removeEventListener("capve:auth-expired", onExpired);
  }, [applyUser]);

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
