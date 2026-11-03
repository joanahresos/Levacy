import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, setCsrf } from './api';

export interface Me {
  user: { id: string; email: string; name: string; role: string; attorneyName?: string | null; mustChangePassword: boolean };
  permissions: string[];
  csrfToken: string;
}
interface AuthCtx { me: Me | null; loading: boolean; can: (p: string) => boolean; refresh: () => Promise<void>; signOut: () => Promise<void>; setMe: (m: Me) => void }
const Ctx = createContext<AuthCtx>(null as never);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMeState] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const setMe = (m: Me) => { setCsrf(m.csrfToken); setMeState(m); };
  const refresh = async () => {
    try { setMe(await api.get<Me>('/api/auth/me')); } catch { setMeState(null); } finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);
  const signOut = async () => { await api.post('/api/auth/logout'); setMeState(null); location.href = '/login'; };
  return <Ctx.Provider value={{ me, loading, can: (p) => !!me?.permissions.includes(p), refresh, signOut, setMe }}>{children}</Ctx.Provider>;
}
export const useAuth = () => useContext(Ctx);
