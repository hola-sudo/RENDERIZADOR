import React, { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { brand } from '../components/landing/content';
import { alertError, alertInfo, btnPrimary, heading, label as labelClass, subheading, input as inputClass } from '../components/ui';

/**
 * Aterrizaje de todo lo que vuelve de fuera: el redirect de Google, el correo
 * de confirmación de cuenta y el de recuperación de contraseña.
 *
 * El cliente de Supabase es el que canjea el código de la URL por una sesión
 * en cuanto carga; esta pantalla solo espera ese resultado y decide a dónde
 * mandar al usuario. Con `?mode=recovery` además pide la contraseña nueva,
 * porque el enlace del correo ya trae una sesión válida para cambiarla.
 */
const AuthCallback: React.FC = () => {
  const { session, loading, updatePassword } = useAuth();
  const [params] = useSearchParams();

  const [settled, setSettled] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const isRecovery = params.get('mode') === 'recovery';

  // Supabase manda el motivo del fallo en la query o en el fragmento, según el
  // flujo; hay que mirar los dos para no dejar al usuario sin explicación.
  const providerError = useMemo(() => {
    const fromHash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    return (
      params.get('error_description') ??
      params.get('error') ??
      fromHash.get('error_description') ??
      fromHash.get('error')
    );
  }, [params]);

  // El canje del código puede terminar después de la primera lectura de la
  // sesión, así que se le da un margen antes de declarar que falló.
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), 2500);
    return () => clearTimeout(timer);
  }, []);

  const handleSavePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (password !== confirmation) {
      setFormError('Las contraseñas no coinciden.');
      return;
    }
    setSaving(true);
    try {
      await updatePassword(password);
      setSaved(true);
    } catch (err: any) {
      setFormError(err.message ?? 'No se pudo cambiar la contraseña.');
    } finally {
      setSaving(false);
    }
  };

  const shell = (children: React.ReactNode) => (
    <div className="min-h-screen bg-shell p-3">
      <div className="min-h-[calc(100vh-1.5rem)] rounded-6xl bg-bone px-5 py-10 sm:px-10">
        <div className="mx-auto w-full max-w-[1180px]">
          <Link to="/" className="flex items-center gap-3">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-ink font-display text-sm font-extrabold text-bone">
              {brand.monogram}
            </span>
            <span className="font-display text-lg font-bold tracking-tight text-ink">
              {brand.name}
              <span className="font-normal text-ink-mute">{brand.nameAccent}</span>
            </span>
          </Link>
        </div>
        <div className="mx-auto mt-16 w-full max-w-[460px] rounded-5xl bg-sand p-7 sm:p-9">{children}</div>
      </div>
    </div>
  );

  if (providerError) {
    return shell(
      <>
        <h1 className={heading}>No pudimos completar el acceso</h1>
        <p className={`mt-3 ${subheading}`}>{providerError}</p>
        <Link to="/login" className={`${btnPrimary} mt-7 w-full py-4`}>Volver a intentar</Link>
      </>,
    );
  }

  if (isRecovery) {
    if (saved) return <Navigate to="/app" replace />;

    return shell(
      <>
        <h1 className={heading}>Elige tu contraseña nueva</h1>
        <p className={`mt-3 ${subheading}`}>Con esta entrarás de ahora en adelante.</p>

        {!session && !settled && <p className={`mt-6 ${alertInfo}`}>Validando el enlace...</p>}

        {!session && settled ? (
          <>
            <p className={`mt-6 ${alertError}`}>
              El enlace ya venció o se usó antes. Pide uno nuevo desde la pantalla de acceso.
            </p>
            <Link to="/login" className={`${btnPrimary} mt-7 w-full py-4`}>Ir a acceso</Link>
          </>
        ) : (
          <form onSubmit={handleSavePassword} className="mt-7">
            <label htmlFor="new-password" className={labelClass}>Contraseña nueva</label>
            <input
              id="new-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              autoComplete="new-password"
              placeholder="••••••••"
              className={`mt-2 ${inputClass}`}
            />

            <label htmlFor="confirm-password" className={`mt-6 ${labelClass}`}>Repítela</label>
            <input
              id="confirm-password"
              type="password"
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              required
              minLength={8}
              autoComplete="new-password"
              placeholder="••••••••"
              className={`mt-2 ${inputClass}`}
            />

            {formError && <p className={`mt-5 ${alertError}`}>{formError}</p>}

            <button type="submit" disabled={saving || !session} className={`${btnPrimary} mt-7 w-full py-4`}>
              {saving ? 'Guardando...' : 'Guardar contraseña'}
            </button>
          </form>
        )}
      </>,
    );
  }

  if (session) return <Navigate to="/app" replace />;

  if (loading || !settled) {
    return shell(
      <>
        <h1 className={heading}>Entrando...</h1>
        <p className={`mt-3 ${subheading}`}>Un momento, estamos validando tu acceso.</p>
      </>,
    );
  }

  return shell(
    <>
      <h1 className={heading}>No pudimos iniciar tu sesión</h1>
      <p className={`mt-3 ${subheading}`}>
        El enlace pudo haber vencido. Vuelve a intentarlo desde la pantalla de acceso.
      </p>
      <Link to="/login" className={`${btnPrimary} mt-7 w-full py-4`}>Ir a acceso</Link>
    </>,
  );
};

export default AuthCallback;
