import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  createUserWithEmailAndPassword,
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
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { apiRequest } from '../lib/api';
import { auth, db, googleProvider, handleFirestoreError, OperationType } from '../lib/firebase';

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
  const [emailProviderDisabledNotice, setEmailProviderDisabledNotice] = useState(false);

  const syncFirestoreUser = useCallback(async (user: FirebaseUser, resolvedActor: ActorProfile) => {
    try {
      const userRef = doc(db, 'users', user.uid);
      const snap = await getDoc(userRef);
      if (!snap.exists()) {
        await setDoc(userRef, {
          uid: user.uid,
          email: resolvedActor.email,
          fullName: resolvedActor.fullName,
          role: resolvedActor.role,
          status: resolvedActor.role === 'admin' ? 'active' : resolvedActor.agentStatus || 'pending_approval',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      if (resolvedActor.role === 'admin') {
        const adminRef = doc(db, 'admins', user.uid);
        const adminSnap = await getDoc(adminRef);
        if (!adminSnap.exists()) {
          await setDoc(adminRef, {
            uid: user.uid,
            email: resolvedActor.email,
            createdAt: serverTimestamp(),
          });
        }
      }
    } catch (err) {
      // Non-fatal if user is pending verification or Firestore rules disallow premature write
      console.warn('Firestore profile sync skipped:', err instanceof Error ? err.message : err);
    }
  }, []);

  const fetchActorProfile = useCallback(
    async (user: FirebaseUser | null) => {
      if (!user) {
        setActor(null);
        setLoading(false);
        return;
      }
      try {
        const data = await apiRequest<AuthMeResponse>('/api/auth/me');
        setActor(data.actor);
        setProductionSigningEnabled(data.productionSigningEnabled);
        setTokenExpiryHours(data.tokenExpiryHours);
        setActiveTemplate(data.activeTemplate);
        await syncFirestoreUser(user, data.actor);
      } catch (err) {
        console.error('Failed to resolve actor profile:', err);
        setActor(null);
      } finally {
        setLoading(false);
      }
    },
    [syncFirestoreUser]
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
      await fetchActorProfile(cred.user);
    } catch (err) {
      handleAuthError(err);
    }
  };

  const loginWithGoogle = async () => {
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      await fetchActorProfile(cred.user);
    } catch (err) {
      handleAuthError(err);
    }
  };

  const completeAgentRegistrationDocs = async (
    user: FirebaseUser,
    params: { fullName: string; agentCode: string; mobile: string }
  ) => {
    const res = await apiRequest<{ status: string; agentCode: string }>('/api/auth/register-agent', {
      method: 'POST',
      body: JSON.stringify(params),
    });

    try {
      await setDoc(doc(db, 'users', user.uid), {
        uid: user.uid,
        email: (user.email || '').toLowerCase(),
        fullName: params.fullName.trim(),
        role: 'agent',
        status: 'pending_approval',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await setDoc(doc(db, 'agents', user.uid), {
        uid: user.uid,
        fullName: params.fullName.trim(),
        agentCode: res.agentCode,
        email: (user.email || '').toLowerCase(),
        mobile: params.mobile.trim(),
        status: 'pending_approval',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (fsErr) {
      handleFirestoreError(fsErr, OperationType.WRITE, `agents/${user.uid}`);
    }
  };

  const registerAgentWithEmail = async (params: {
    fullName: string;
    agentCode: string;
    email: string;
    mobile: string;
    password: string;
  }) => {
    try {
      const cred = await createUserWithEmailAndPassword(auth, params.email.trim(), params.password);
      await updateProfile(cred.user, { displayName: params.fullName.trim() });
      await sendEmailVerification(cred.user);
      await completeAgentRegistrationDocs(cred.user, {
        fullName: params.fullName,
        agentCode: params.agentCode,
        mobile: params.mobile,
      });
      await fetchActorProfile(cred.user);
    } catch (err) {
      handleAuthError(err);
    }
  };

  const completeGoogleAgentRegistration = async (params: {
    fullName: string;
    agentCode: string;
    mobile: string;
  }) => {
    if (!auth.currentUser) throw new Error('Sign in with Google first.');
    await completeAgentRegistrationDocs(auth.currentUser, params);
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
