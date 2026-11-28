import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from './services/supabaseClient';
import { getAccount } from './services/apiService';
import type { Account, CreditPrice } from './types';

interface AuthContextValue {
  session: Session | null;
  loading: boolean;
  /** Plan, saldo y tarifario. null mientras carga o si no hay sesión. */
  account: Account | null;
  accountError: string | null;
  /** Vuelve a leer el saldo del backend. */
  refreshAccount: () => Promise<void>;
  /**
   * Fija el saldo con el que el backend acaba de responder, sin otra llamada:
   * cada render ya devuelve el saldo resultante.
   */
  setCredits: (credits: number) => void;
  /** Precio de una acción, de la tabla credit_prices. */
  priceOf: (action: string) => CreditPrice | undefined;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (
    email: string,
    password: string,
    profile: { fullName: string; company?: string },
  ) => Promise<SignUpResult>;
  /** Entra con Google. Redirige fuera de la app; no regresa. */
  signInWithGoogle: () => Promise<void>;
  sendPasswordReset: (email: string) => Promise<void>;
  updatePassword: (password: string) => Promise<void>;
  signOut: () => Promise<void>;
}

export interface SignUpResult {
  /** Hay que confirmar el correo antes de poder entrar. */
  needsConfirmation: boolean;
  /** Ese correo ya tiene cuenta: hay que iniciar sesión, no registrarse. */
  alreadyRegistered: boolean;
}

// A donde vuelve el navegador después de Google o de un correo de Supabase.
// Tiene que estar en la lista de Redirect URLs del proyecto de Supabase.
const authCallbackUrl = (params = '') =>
  `${window.location.origin}/auth/callback${params}`;

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [account, setAccount] = useState<Account | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);

  useEffect(() => {
    // Sesión inicial (si el usuario ya había iniciado sesión).
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setLoading(false);
    });

    // Escucha cambios de sesión (login / logout / refresh de token).
    const { data: sub } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession);
    });

    return () => sub.subscription.unsubscribe();
  }, []);

  const refreshAccount = useCallback(async () => {
    try {
      setAccount(await getAccount());
      setAccountError(null);
    } catch (err: any) {
      // Un fallo aquí no debe tumbar la app: el usuario sigue pudiendo navegar
      // y el backend es el que de todos modos decide si hay saldo.
      setAccount(null);
      setAccountError(err?.message ?? 'No se pudo leer tu plan.');
    }
  }, []);

  // El saldo se carga al entrar y se vuelve a leer si cambia la sesión.
  useEffect(() => {
    if (!session) {
      setAccount(null);
      setAccountError(null);
      return;
    }
    void refreshAccount();
  }, [session?.user?.id, refreshAccount]);

  const setCredits = useCallback((credits: number) => {
    setAccount((prev) => (prev ? { ...prev, credits_available: credits } : prev));
  }, []);

  const priceOf = useCallback(
    (action: string) => account?.prices.find((p) => p.action === action),
    [account],
  );

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  };

  /**
   * Alta de cuenta con correo y contraseña.
   *
   * `data` viaja a raw_user_meta_data, de donde el trigger de Supabase saca el
   * nombre para dejar el perfil completo desde el primer momento.
   */
  const signUp = async (
    email: string,
    password: string,
    profile: { fullName: string; company?: string },
  ): Promise<SignUpResult> => {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: profile.fullName, company: profile.company ?? null },
        emailRedirectTo: authCallbackUrl(),
      },
    });
    if (error) throw error;

    // Supabase no delata qué correos ya existen: ante un alta duplicada
    // responde 200 con un usuario SIN identidades en lugar de un error. Esa
    // lista vacía es la única señal, y sin revisarla le diríamos al usuario
    // "te mandamos un correo" por una cuenta que ya tiene.
    const alreadyRegistered = Boolean(data.user && (data.user.identities?.length ?? 0) === 0);

    return {
      alreadyRegistered,
      needsConfirmation: !data.session && !alreadyRegistered,
    };
  };

  /**
   * Entra con Google. No hace falta Passport ni un endpoint propio: Supabase
   * es el que habla con Google y emite el mismo JWT que usan las políticas RLS,
   * así que la sesión que vuelve funciona igual que la de correo y contraseña.
   */
  const signInWithGoogle = async () => {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: authCallbackUrl(),
        queryParams: {
          // Deja que el usuario elija la cuenta en vez de entrar con la última
          // que usó en el navegador.
          prompt: 'select_account',
        },
      },
    });
    if (error) throw error;
  };

  const sendPasswordReset = async (email: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: authCallbackUrl('?mode=recovery'),
    });
    if (error) throw error;
  };

  /** Fija la contraseña nueva. Requiere la sesión del enlace de recuperación. */
  const updatePassword = async (password: string) => {
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw error;
  };

  const signOut = async () => {
    await supabase.auth.signOut();
  };

  return (
    <AuthContext.Provider
      value={{
        session,
        loading,
        account,
        accountError,
        refreshAccount,
        setCredits,
        priceOf,
        signIn,
        signUp,
        signInWithGoogle,
        sendPasswordReset,
        updatePassword,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextValue => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth debe usarse dentro de <AuthProvider>.');
  return ctx;
};
