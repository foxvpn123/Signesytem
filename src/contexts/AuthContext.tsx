import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  onAuthStateChanged,
  reload,
  sendPasswordResetEmail,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signOut,
  type User as FirebaseUser,
} from 'firebase/auth';
import { apiRequest } from '../lib/api';
import { auth } from '../lib/firebase';

export interface ActorProfile {
  uid: string;
  email: string;
  emailVerified: boolean;
  role: 'admin' | 'agent';
  agentStatus: 'pending_approval' | 'active' | 'rejected' | 'suspended' | null;
  agentCode: string | null;
  fullName: string;
}

interface AuthMeResponse {
  actor: ActorProfile;
  productionSigningEnabled: boolean;
  tokenExpiryHours: number;
  activeTemplate: {
    templateId: string;
    name: string;
    version: number;
  } | null;
}

interface RegisterAgentPayload {
  fullName: string;
  agentCode: string;
  email: string;
  mobile: string;
  password: string;
  confirmPassword: string;
}

interface RegisterAgentResponse {
  ok: boolean;
  status: string;
  agentCode: string;
  message: string;
}

interface AuthContextValue {
  firebaseUser: FirebaseUser | null;
  actor: ActorProfile | null;
  productionSigningEnabled: boolean;
  tokenExpiryHours: number;
  activeTemplate: AuthMeResponse['activeTemplate'];
  loading: boolean;
  profileError: string | null;
  refreshProfile: () => Promise<void>;
  loginWithAgentCode: (agentCode: string, password: string) => Promise<ActorProfile | null>;
  loginAdminWithEmail: (email: string, password: string) => Promise<ActorProfile | null>;
  registerAgentAccount: (params: RegisterAgentPayload) => Promise<RegisterAgentResponse>;
  requestAgentPasswordReset: (agentCode: string) => Promise<string>;
  requestAdminPasswordReset: (email: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [actor, setActor] = useState<ActorProfile | null>(null);
  const [productionSigningEnabled, setProductionSigningEnabled] = useState(false);
  const [tokenExpiryHours, setTokenExpiryHours] = useState(24);
  const [activeTemplate, setActiveTemplate] = useState<AuthMeResponse['activeTemplate']>(null);
  const [loading, setLoading] = useState(true);
  const [profileError, setProfileError] = useState<string | null>(null);

  const fetchActorProfile = useCallback(
    async (user: FirebaseUser | null, throwOnError = false): Promise<ActorProfile | null> => {
      if (!user) {
        setActor(null);
        setProfileError(null);
        setLoading(false);
        return null;
      }
      try {
        const token = await user.getIdToken();
        const data = await apiRequest<AuthMeResponse>('/api/auth/me', {
          headers: { Authorization: `Bearer ${token}` },
        });
        setActor(data.actor);
        setProfileError(null);
        setProductionSigningEnabled(data.productionSigningEnabled);
        setTokenExpiryHours(data.tokenExpiryHours);
        setActiveTemplate(data.activeTemplate);
        return data.actor;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to reach SignFlow backend service.';
        console.error('Failed to resolve actor profile:', err);
        setActor(null);
        setProfileError(message);
        if (throwOnError) {
          throw new Error(message);
        }
        return null;
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      if (user) {
        setLoading(true);
        fetchActorProfile(user);
      } else {
        setActor(null);
        setLoading(false);
      }
    });
    return () => unsub();
  }, [fetchActorProfile]);

  const refreshProfile = useCallback(async () => {
    if (!auth.currentUser) return;
    await reload(auth.currentUser);
    await auth.currentUser.getIdToken(true);
    await fetchActorProfile(auth.currentUser);
  }, [fetchActorProfile]);

  const mapAdminAuthError = (err: unknown): never => {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = String((err as { code: unknown }).code);
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-email'
      ) {
        throw new Error('Invalid administrator email or password.');
      }
      if (code === 'auth/too-many-requests') {
        throw new Error('Too many failed sign-in attempts. Please wait and try again.');
      }
      if (code === 'auth/user-disabled') {
        throw new Error('This administrator account has been disabled.');
      }
    }
    throw err instanceof Error ? err : new Error('Administrator sign-in failed.');
  };

  const loginWithAgentCode = async (agentCode: string, password: string): Promise<ActorProfile | null> => {
    const data = await apiRequest<{ customToken: string }>('/api/auth/agent-login', {
      method: 'POST',
      requireAuth: false,
      body: JSON.stringify({ agentCode, password }),
    });

    const cred = await signInWithCustomToken(auth, data.customToken);
    setFirebaseUser(cred.user);
    return fetchActorProfile(cred.user, true);
  };

  const loginAdminWithEmail = async (email: string, password: string): Promise<ActorProfile | null> => {
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
      const resolved = await fetchActorProfile(cred.user, true);
      if (!resolved || resolved.role !== 'admin') {
        await signOut(auth).catch(() => {});
        setFirebaseUser(null);
        setActor(null);
        throw new Error('Access denied. This portal is restricted to authorized administrators.');
      }
      if (!resolved.emailVerified) {
        await signOut(auth).catch(() => {});
        setFirebaseUser(null);
        setActor(null);
        throw new Error('Administrator email address must be verified before signing in.');
      }
      setFirebaseUser(cred.user);
      return resolved;
    } catch (err) {
      return mapAdminAuthError(err);
    }
  };

  const registerAgentAccount = async (params: RegisterAgentPayload): Promise<RegisterAgentResponse> => {
    return apiRequest<RegisterAgentResponse>('/api/auth/agent-register', {
      method: 'POST',
      requireAuth: false,
      body: JSON.stringify(params),
    });
  };

  const requestAgentPasswordReset = async (agentCode: string): Promise<string> => {
    const res = await apiRequest<{ ok: boolean; message: string }>('/api/auth/forgot-password', {
      method: 'POST',
      requireAuth: false,
      body: JSON.stringify({ agentCode }),
    });
    return res.message;
  };

  const requestAdminPasswordReset = async (email: string): Promise<void> => {
    try {
      await sendPasswordResetEmail(auth, email.trim());
    } catch {
      // Do not reveal whether an email exists
    }
  };

  const logout = async () => {
    await signOut(auth);
    setFirebaseUser(null);
    setActor(null);
    setProfileError(null);
  };

  return (
    <AuthContext.Provider
      value={{
        firebaseUser,
        actor,
        productionSigningEnabled,
        tokenExpiryHours,
        activeTemplate,
        loading,
        profileError,
        refreshProfile,
        loginWithAgentCode,
        loginAdminWithEmail,
        registerAgentAccount,
        requestAgentPasswordReset,
        requestAdminPasswordReset,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
