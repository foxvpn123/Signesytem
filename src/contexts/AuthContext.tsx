import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  deleteUser,
  onAuthStateChanged,
  reload,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User as FirebaseUser,
} from 'firebase/auth';
import { apiRequest } from '../lib/api';
import { auth, googleProvider } from '../lib/firebase';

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

interface AuthContextValue {
  firebaseUser: FirebaseUser | null;
  actor: ActorProfile | null;
  productionSigningEnabled: boolean;
  tokenExpiryHours: number;
  activeTemplate: AuthMeResponse['activeTemplate'];
  loading: boolean;
  profileError: string | null;
  emailProviderDisabledNotice: boolean;
  refreshProfile: () => Promise<void>;
  loginWithEmail: (email: string, password: string) => Promise<void>;
  loginWithGoogle: () => Promise<void>;
  registerAgentWithEmail: (params: {
    fullName: string;
    agentCode: string;
    email: string;
    mobile: string;
    password: string;
  }) => Promise<void>;
  completeGoogleAgentRegistration: (params: {
    fullName: string;
    agentCode: string;
    mobile: string;
  }) => Promise<void>;
  resendVerificationEmail: () => Promise<void>;
  requestPasswordReset: (email: string) => Promise<void>;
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
  const [emailProviderDisabledNotice, setEmailProviderDisabledNotice] = useState(false);
  const isRegisteringRef = useRef(false);

  const fetchActorProfile = useCallback(async (user: FirebaseUser | null, throwOnError = false) => {
    if (!user) {
      setActor(null);
      setProfileError(null);
      setLoading(false);
      return;
    }
    try {
      const data = await apiRequest<AuthMeResponse>('/api/auth/me');
      setActor(data.actor);
      setProfileError(null);
      setProductionSigningEnabled(data.productionSigningEnabled);
      setTokenExpiryHours(data.tokenExpiryHours);
      setActiveTemplate(data.activeTemplate);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to reach SignFlow backend service.';
      console.error('Failed to resolve actor profile:', err);
      setActor(null);
      setProfileError(message);
      if (throwOnError) {
        throw new Error(message);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      if (isRegisteringRef.current) {
        return;
      }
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

  const handleAuthError = (err: unknown): never => {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = String((err as { code: unknown }).code);
      if (code === 'auth/operation-not-allowed') {
        setEmailProviderDisabledNotice(true);
        throw new Error(
          'Email/Password sign-in is not yet enabled in the Firebase Console for this project. Enable Email/Password under Authentication > Sign-in method, or use Google Sign-In below.'
        );
      }
      if (code === 'auth/email-already-in-use') {
        throw new Error('An account with this email address already exists.');
      }
      if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
        throw new Error('Invalid email address or password.');
      }
      if (code === 'auth/weak-password') {
        throw new Error('Password must be at least 6 characters.');
      }
    }
    throw err instanceof Error ? err : new Error('Authentication failed.');
  };

  const loginWithEmail = async (email: string, password: string) => {
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
      await fetchActorProfile(cred.user, true);
    } catch (err) {
      handleAuthError(err);
    }
  };

  const loginWithGoogle = async () => {
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      await fetchActorProfile(cred.user, true);
    } catch (err) {
      handleAuthError(err);
    }
  };

  const registerAgentWithEmail = async (params: {
    fullName: string;
    agentCode: string;
    email: string;
    mobile: string;
    password: string;
  }) => {
    let createdUser: FirebaseUser | null = null;
    isRegisteringRef.current = true;
    try {
      const cred = await createUserWithEmailAndPassword(auth, params.email.trim(), params.password);
      createdUser = cred.user;

      await updateProfile(createdUser, { displayName: params.fullName.trim() });
      const idToken = await createdUser.getIdToken(true);

      await apiRequest<{ status: string; agentCode: string }>('/api/auth/register-agent', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          fullName: params.fullName,
          agentCode: params.agentCode,
          mobile: params.mobile,
        }),
      });

      await sendEmailVerification(createdUser).catch((verifyErr) => {
        console.warn('Verification email dispatch warning:', verifyErr);
      });

      setFirebaseUser(createdUser);
      await fetchActorProfile(createdUser);
    } catch (err) {
      // Prevent orphaned Firebase Auth accounts when backend registration fails
      if (createdUser) {
        try {
          await deleteUser(createdUser);
        } catch {
          await signOut(auth).catch(() => {});
        }
        setFirebaseUser(null);
        setActor(null);
      }
      handleAuthError(err);
    } finally {
      isRegisteringRef.current = false;
    }
  };

  const completeGoogleAgentRegistration = async (params: {
    fullName: string;
    agentCode: string;
    mobile: string;
  }) => {
    if (!auth.currentUser) throw new Error('Sign in with Google first.');
    await apiRequest<{ status: string; agentCode: string }>('/api/auth/register-agent', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    await fetchActorProfile(auth.currentUser);
  };

  const resendVerificationEmail = async () => {
    if (!auth.currentUser) throw new Error('Not signed in.');
    await sendEmailVerification(auth.currentUser);
  };

  const requestPasswordReset = async (email: string) => {
    try {
      await sendPasswordResetEmail(auth, email.trim());
    } catch (err) {
      handleAuthError(err);
    }
  };

  const logout = async () => {
    await signOut(auth);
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
        emailProviderDisabledNotice,
        refreshProfile,
        loginWithEmail,
        loginWithGoogle,
        registerAgentWithEmail,
        completeGoogleAgentRegistration,
        resendVerificationEmail,
        requestPasswordReset,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
