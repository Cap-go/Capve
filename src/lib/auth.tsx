import { logoutSession } from "./logout";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, setRequestAccount, type User } from "./api";
import { prefetchDashboardReads } from "./dashboard-preload";

type AuthState = {
  user: User | null;
  loading: boolean;
  refresh: () => Promise<void>;
  setUser: (user: User | null) => void;
  logout: () => Promise<void>;
  logoutAll: () => Promise<void>;
};

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, updateUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  // A slow /api/auth/me from the first paint must not clear a user just registered.
  const revision = useRef(0);
  const publish = (next: User | null, rev: number) => {
    if (rev !== revision.current) return;
    setRequestAccount(next?.account_id ?? null);
    updateUser(next);
  };
  const setUser = (next: User | null) => {
    publish(next, ++revision.current);
  };

  const refresh = async () => {
    const rev = ++revision.current;
    try {
      const { user: next } = await api.me();
      publish(next, rev);
    } catch {
      publish(null, rev);
    }
  };

  const logout = async () => {
    await logoutSession(user?.id, "current").catch(() => undefined);
    setUser(null);
  };

  const logoutAll = async () => {
    await logoutSession(user?.id, "all");
    setUser(null);
  };

  useEffect(() => {
    if (window.location.pathname.startsWith("/app")) prefetchDashboardReads();
    refresh().finally(() => setLoading(false));
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, refresh, setUser, logout, logoutAll }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth requires AuthProvider");
  return ctx;
}
