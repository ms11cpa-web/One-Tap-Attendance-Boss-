import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { User, OfficeSettings } from '../types';
import { apiRequest, ApiError, setStoredToken, getStoredToken } from '../api/client';
import { currentPushEndpoint } from '../api/push-device';
import { useWorkforceRevision } from '../api/workforce-refresh';

interface AuthContextType {
  user: User | null;
  settings: OfficeSettings | null;
  loading: boolean;
  login: (employeeId: string, password: string, rememberDevice: boolean) => Promise<{ success: boolean; error?: string }>; 
  logout: () => Promise<void>;
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<OfficeSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const workforceRevision=useWorkforceRevision();

  const refreshMe = useCallback(async () => {
    try {
      const data = await apiRequest<{ user: User; settings: OfficeSettings }>('/api/auth/me');
      setUser(data.user);
      setSettings(data.settings);
    } catch {
      // If token is invalid or expired, clear stored token
      setStoredToken(null);
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setStoredToken(null);
    refreshMe();
  }, [refreshMe]);

  // Refresh connected office settings and identity, without clearing a valid
  // session on a temporary network error.
  useEffect(()=>{
    if(!user||workforceRevision===0)return;
    let active=true;
    apiRequest<{user:User;settings:OfficeSettings}>('/api/auth/me').then(result=>{
      if(active){setUser(result.user);setSettings(result.settings);}
    }).catch(error=>{if(active&&error instanceof ApiError&&error.status===401){setUser(null);setSettings(null);}});
    return()=>{active=false;};
  },[user?.id,workforceRevision]);

  // Real user interaction extends a remembered device. No passive polling of activity.
  useEffect(() => {
    if (!user) return;
    let lastActivity = 0;
    const onActivity = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastActivity < 30 * 60 * 1000) return;
      lastActivity = Date.now();
      apiRequest('/api/auth/activity', { method: 'POST', body: '{}' }).catch(() => {});
    };
    document.addEventListener('pointerdown', onActivity, { passive: true });
    document.addEventListener('keydown', onActivity);
    return () => {
      document.removeEventListener('pointerdown', onActivity);
      document.removeEventListener('keydown', onActivity);
    };
  }, [user]);

  const login = async (employeeId: string, password: string, rememberDevice: boolean) => {
    try {
      const res = await apiRequest<{
        success: boolean;
        user: User;
        settings?: OfficeSettings;
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ employee_id: employeeId, password, remember_device: rememberDevice }),
      });

      setStoredToken(null);
      if (res.user) {
        setUser(res.user);
      }
      if (res.settings) {
        setSettings(res.settings);
      }

      // Also trigger refreshMe in background to ensure all session state is synced
      refreshMe();

      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Login failed';
      return { success: false, error: msg };
    }
  };

  const logout = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST',body:JSON.stringify({push_endpoint:await currentPushEndpoint()}) });
    } catch {
      // ignore
    } finally {
      setStoredToken(null);
      setUser(null);
    }
  };

  return (
    <AuthContext.Provider value={{ user, settings, loading, login, logout, refreshMe }}>
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
