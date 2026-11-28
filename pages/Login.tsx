import React, { useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { brand } from '../components/landing/content';

type Mode = 'signin' | 'signup' | 'recover';

// Marca oficial de Google. Va en SVG y no como imagen remota: la CSP del
// hosting bloquea recursos de terceros y el botón quedaría sin logo.
const GoogleMark: React.FC = () => (
  <svg className="h-[18px] w-[18px]" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#4285F4" d="M45.12 24.5c0-1.56-.14-3.06-.4-4.5H24v8.51h11.84c-.51 2.75-2.06 5.08-4.39 6.64v5.52h7.11c4.16-3.83 6.56-9.47 6.56-16.17z" />
    <path fill="#34A853" d="M24 46c5.94 0 10.92-1.97 14.56-5.33l-7.11-5.52c-1.97 1.32-4.49 2.1-7.45 2.1-5.73 0-10.58-3.87-12.31-9.07H4.34v5.7C7.96 41.07 15.4 46 24 46z" />
    <path fill="#FBBC05" d="M11.69 28.18A13.21 13.21 0 0 1 11 24c0-1.45.25-2.86.69-4.18v-5.7H4.34A21.98 21.98 0 0 0 2 24c0 3.55.85 6.91 2.34 9.88l7.35-5.7z" />
    <path fill="#EA4335" d="M24 10.75c3.23 0 6.13 1.11 8.41 3.29l6.31-6.31C34.91 4.18 29.93 2 24 2 15.4 2 7.96 6.93 4.34 14.12l7.35 5.7c1.73-5.2 6.58-9.07 12.31-9.07z" />
  </svg>
);

const Login: React.FC = () => {
  const {
    session,
    loading: sessionLoading,
    signIn,
    signUp,
    signInWithGoogle,
    sendPasswordReset,
  } = useAuth();
  const location = useLocation() as { state?: { from?: string } };

  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [company, setCompany] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);

  // Si ya hay sesión, no tiene caso mostrar el formulario.
  if (!sessionLoading && session) {
    return <Navigate to={location.state?.from ?? '/app'} replace />;
  }

  const switchMode = (next: Mode) => {
    setMode(next);
    setError(null);
    setNotice(null);
  };

  const handleGoogle = async () => {
    setError(null);
    setNotice(null);
    setGoogleLoading(true);
    try {
      // Redirige fuera de la app; vuelve a /auth/callback.
      await signInWithGoogle();
    } catch (err: any) {
      setError(err.message ?? 'No se pudo abrir el acceso con Google.');
      setGoogleLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      if (mode === 'signin') {
        await signIn(email, password);
        // AuthContext actualiza la sesión y el Navigate de arriba hace el resto.
      } else if (mode === 'recover') {
        await sendPasswordReset(email);
        setNotice(
          'Si ese correo tiene cuenta, te llegará un enlace para elegir una contraseña nueva.',
        );
      } else {
        const { needsConfirmation, alreadyRegistered } = await signUp(email, password, {
          fullName,
          company: company.trim() || undefined,
        });

        // Supabase responde igual para un correo nuevo y para uno ya
        // registrado (no delata qué correos existen), así que hay que
        // mandarlo a iniciar sesión en vez de prometerle un correo.
        if (alreadyRegistered) {
          setMode('signin');
          setNotice('Ese correo ya tiene cuenta. Inicia sesión o recupera tu contraseña.');
        } else if (needsConfirmation) {
          setNotice('Te mandamos un correo para confirmar tu cuenta. Ábrelo y vuelve a entrar.');
        }
      }
    } catch (err: any) {
      setError(err.message ?? 'No se pudo completar la operación.');
    } finally {
      setLoading(false);
    }
  };

  const inputClass =
    'w-full rounded-2xl border border-line bg-white px-4 py-3.5 text-[15px] text-ink outline-none transition placeholder:text-ink-mute/70 focus:border-ink';

  return (
    <div className="min-h-screen bg-shell p-3">
      <div className="min-h-[calc(100vh-1.5rem)] rounded-6xl bg-bone px-5 py-10 sm:px-10">
        <div className="mx-auto flex w-full max-w-[1180px] items-center justify-between">
          <Link to="/" className="flex items-center gap-3">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-ink font-display text-sm font-extrabold text-bone">
              {brand.monogram}
            </span>
            <span className="font-display text-lg font-bold tracking-tight text-ink">
              {brand.name}
              <span className="font-normal text-ink-mute">{brand.nameAccent}</span>
            </span>
          </Link>
          <Link
            to="/"
            className="text-sm font-medium text-ink-soft underline decoration-line underline-offset-4 transition hover:text-ink"
          >
            Volver al inicio
          </Link>
        </div>

        <div className="mx-auto mt-14 w-full max-w-[460px] sm:mt-24">
          <span className="inline-flex items-center gap-2 rounded-full bg-white px-4 py-1.5 text-[13px] font-medium text-ink">
            <span className="h-1.5 w-1.5 rounded-full bg-ink" />
            {mode === 'signin' ? 'Acceso' : mode === 'signup' ? 'Nueva cuenta' : 'Recuperar acceso'}
          </span>

          <h1 className="mt-6 font-display text-[2.4rem] font-bold leading-[1.05] tracking-[-0.03em] text-ink sm:text-5xl">
            {mode === 'signin' ? 'Entra a tu' : mode === 'signup' ? 'Crea tu' : 'Recupera tu'}
            <br />
            <span className="text-ink-mute">
              {mode === 'signin' ? 'estudio' : mode === 'signup' ? 'cuenta' : 'contraseña'}
            </span>
          </h1>
          <p className="mt-4 text-[15px] leading-relaxed text-ink-soft">
            {mode === 'signin'
              ? 'Accede a tus renders, recorridos e historial.'
              : mode === 'signup'
                ? 'Regístrate para transformar tu primer modelo 3D en un render fotorrealista.'
                : 'Escribe tu correo y te mandamos un enlace para elegir una contraseña nueva.'}
          </p>

          <div className="mt-9 rounded-5xl bg-sand p-7 sm:p-9">
            {/* Google va arriba: es el camino que la mayoría va a tomar y no
                tiene el problema de confirmar correo ni de olvidar contraseñas. */}
            {mode !== 'recover' && (
              <>
                <button
                  type="button"
                  onClick={handleGoogle}
                  disabled={googleLoading || loading}
                  className="flex w-full items-center justify-center gap-3 rounded-full border border-line bg-white px-6 py-4 text-[14px] font-semibold text-ink transition duration-200 hover:border-ink disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <GoogleMark />
                  {googleLoading ? 'Abriendo Google...' : 'Continuar con Google'}
                </button>

                <div className="my-7 flex items-center gap-4">
                  <span className="h-px flex-1 bg-line" />
                  <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-mute">
                    o con tu correo
                  </span>
                  <span className="h-px flex-1 bg-line" />
                </div>
              </>
            )}

            <form onSubmit={handleSubmit}>
              {/* El nombre se pide en el alta porque el perfil lo necesita para
                  facturación y soporte; si no se captura aquí, nadie lo llena. */}
              {mode === 'signup' && (
                <>
                  <label htmlFor="full-name" className="block text-[12px] font-semibold uppercase tracking-[0.12em] text-ink-mute">
                    Nombre
                  </label>
                  <input
                    id="full-name"
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    required
                    autoComplete="name"
                    placeholder="Tu nombre"
                    className={`mt-2 ${inputClass}`}
                  />

                  <label htmlFor="company" className="mt-6 block text-[12px] font-semibold uppercase tracking-[0.12em] text-ink-mute">
                    Estudio <span className="font-normal normal-case tracking-normal">(opcional)</span>
                  </label>
                  <input
                    id="company"
                    type="text"
                    value={company}
                    onChange={(e) => setCompany(e.target.value)}
                    autoComplete="organization"
                    placeholder="Nombre de tu estudio"
                    className={`mt-2 ${inputClass}`}
                  />

                  <label htmlFor="email" className="mt-6 block text-[12px] font-semibold uppercase tracking-[0.12em] text-ink-mute">
                    Correo
                  </label>
                </>
              )}

              {mode !== 'signup' && (
                <label htmlFor="email" className="block text-[12px] font-semibold uppercase tracking-[0.12em] text-ink-mute">
                  Correo
                </label>
              )}
              <input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete="email"
                placeholder="tu@estudio.mx"
                className={`mt-2 ${inputClass}`}
              />

              {mode !== 'recover' && (
                <>
                  <div className="mt-6 flex items-baseline justify-between gap-3">
                    <label
                      htmlFor="password"
                      className="block text-[12px] font-semibold uppercase tracking-[0.12em] text-ink-mute"
                    >
                      Contraseña
                    </label>
                    {mode === 'signin' && (
                      <button
                        type="button"
                        onClick={() => switchMode('recover')}
                        className="text-[13px] font-medium text-ink-soft underline decoration-line underline-offset-4 transition hover:text-ink"
                      >
                        ¿La olvidaste?
                      </button>
                    )}
                  </div>
                  <input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    minLength={mode === 'signup' ? 8 : 6}
                    autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                    placeholder="••••••••"
                    className={`mt-2 ${inputClass}`}
                  />
                  {mode === 'signup' && (
                    <p className="mt-2 text-[13px] leading-relaxed text-ink-mute">
                      Mínimo 8 caracteres.
                    </p>
                  )}
                </>
              )}

              {error && (
                <p className="mt-5 rounded-2xl border border-red-200 bg-red-50 p-4 text-[14px] text-red-800">
                  {error}
                </p>
              )}
              {notice && (
                <p className="mt-5 rounded-2xl border border-line bg-white p-4 text-[14px] text-ink-soft">
                  {notice}
                </p>
              )}

              <button
                type="submit"
                disabled={loading || googleLoading}
                className="mt-7 w-full rounded-full bg-ink px-6 py-4 text-[12px] font-semibold uppercase tracking-[0.12em] text-bone transition duration-200 hover:bg-ink-soft disabled:cursor-not-allowed disabled:opacity-40"
              >
                {loading
                  ? 'Un momento...'
                  : mode === 'signin'
                    ? 'Entrar'
                    : mode === 'signup'
                      ? 'Crear cuenta'
                      : 'Mandar enlace'}
              </button>

              {mode === 'signup' && (
                <p className="mt-5 text-center text-[12px] leading-relaxed text-ink-mute">
                  Al crear tu cuenta aceptas los términos del servicio y el aviso de privacidad.
                  Te damos 30 créditos de cortesía para probar.
                </p>
              )}

              <p className="mt-6 text-center text-[14px] text-ink-soft">
                {mode === 'signin' ? (
                  <>
                    ¿Todavía no tienes cuenta?{' '}
                    <button
                      type="button"
                      onClick={() => switchMode('signup')}
                      className="font-semibold text-ink underline decoration-line underline-offset-4"
                    >
                      Créala aquí
                    </button>
                  </>
                ) : (
                  <>
                    ¿Ya tienes cuenta?{' '}
                    <button
                      type="button"
                      onClick={() => switchMode('signin')}
                      className="font-semibold text-ink underline decoration-line underline-offset-4"
                    >
                      Inicia sesión
                    </button>
                  </>
                )}
              </p>
            </form>
          </div>

          <p className="mt-6 text-center text-[13px] text-ink-mute">
            ¿Dudas con tu plan? Escríbenos a{' '}
            <a href={`mailto:${brand.email}`} className="underline decoration-line underline-offset-4">
              {brand.email}
            </a>
          </p>
        </div>
      </div>
    </div>
  );
};

export default Login;
