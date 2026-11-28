// Cobro por créditos.
//
// Todo el movimiento de saldo vive en Postgres (supabase-setup-billing.sql):
// aquí solo se llaman sus funciones y se traducen sus errores a algo que el
// handler HTTP pueda devolver. El saldo NO se lee para decidir y después
// escribir desde Node: eso sería una condición de carrera (dos renders en
// paralelo dejarían el saldo en negativo). Las funciones de la BD cobran bajo
// un lock de la fila del perfil, así que la decisión y el cargo son atómicos.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RenderModelKey, RenderSize } from './imageProviders.js';

// Claves de public.credit_prices. El precio de cada una vive en la BD, no aquí:
// cambiar cuánto cuesta un video es un UPDATE, no un deploy.
export type CreditAction =
  | 'image_standard_2k'
  | 'image_standard_4k'
  | 'image_pro_2k'
  | 'image_pro_4k'
  | 'video_1080p'
  | 'video_upscale_4k';

/** Traduce la combinación modelo+resolución del render a su clave de precio. */
export const imageAction = (model: RenderModelKey, size: RenderSize): CreditAction =>
  `image_${model}_${size.toLowerCase()}` as CreditAction;

// ── Errores ─────────────────────────────────────────────────────────────────

// Las funciones de la BD lanzan excepciones con estos prefijos; PostgREST las
// entrega en error.message.
const CREDIT_CODES = [
  'INSUFFICIENT_CREDITS',
  'ACCOUNT_SUSPENDED',
  'JOB_EXPIRED',
  'JOB_CLOSED',
  'JOB_NOT_FOUND',
  'UNKNOWN_ACTION',
  'UNKNOWN_PLAN',
  'PROFILE_NOT_FOUND',
  'NOT_AUTHENTICATED',
  'INVALID_STATUS',
] as const;

export type CreditCode = (typeof CREDIT_CODES)[number];

export class CreditError extends Error {
  constructor(public readonly code: CreditCode, message: string) {
    super(message);
    this.name = 'CreditError';
  }
}

/** Falla del proveedor de IA (Gemini/Replicate), no del cobro. */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

const asCreditError = (message: string): CreditError | null => {
  const code = CREDIT_CODES.find((c) => message.startsWith(c));
  return code ? new CreditError(code, message) : null;
};

const rpc = async <T>(
  client: SupabaseClient,
  fn: string,
  args: Record<string, unknown>,
): Promise<T> => {
  const { data, error } = await client.rpc(fn, args);
  if (error) {
    const credit = asCreditError(error.message ?? '');
    if (credit) throw credit;
    throw new Error(`Fallo en ${fn}: ${error.message ?? 'error desconocido'}`);
  }
  return data as T;
};

// ── Forma de las respuestas de la BD ────────────────────────────────────────

export interface JobStart {
  job_id: string;
  credits_charged: number;
  attempts_included: number;
  attempts_used: number;
  credits_available: number;
  reused: boolean;
}

export interface AttemptReserved {
  job_id: string;
  attempt: number;
  attempts_included: number;
  attempts_left: number;
  extra_charged: number;
  credits_available: number;
}

export interface AttemptSettled {
  job_id: string;
  attempts_used: number;
  attempts_left: number;
  refunded: number;
  credits_available: number;
}

export interface JobFinished {
  job_id: string;
  status: string;
  refunded: number;
  credits_available: number;
}

export interface CreditQuote {
  action: CreditAction;
  label: string;
  credits: number;
  included_attempts: number;
  extra_attempt_credits: number;
  credits_available: number;
  affordable: boolean;
}

// ── API ─────────────────────────────────────────────────────────────────────

/** Abre un job y cobra su precio. Idempotente por idempotencyKey. */
export const startJob = (
  client: SupabaseClient,
  action: CreditAction,
  params: Record<string, unknown> = {},
  idempotencyKey?: string,
): Promise<JobStart> =>
  rpc(client, 'start_render_job', {
    p_action: action,
    p_params: params,
    p_idempotency_key: idempotencyKey ?? null,
  });

/**
 * Reserva una generación. Se llama ANTES de pedirle nada al proveedor: si al
 * usuario se le acabaron los retries incluidos y no tiene saldo, lanza
 * INSUFFICIENT_CREDITS y nos ahorra el costo de generar algo que no podemos
 * cobrar.
 */
export const registerAttempt = (client: SupabaseClient, jobId: string): Promise<AttemptReserved> =>
  rpc(client, 'register_render_attempt', { p_job_id: jobId });

/** Cierra la generación reservada. Si falló, devuelve el crédito y el retry. */
export const settleAttempt = (
  client: SupabaseClient,
  jobId: string,
  succeeded: boolean,
  error?: string,
): Promise<AttemptSettled> =>
  rpc(client, 'settle_render_attempt', {
    p_job_id: jobId,
    p_succeeded: succeeded,
    p_error: error ?? null,
  });

/**
 * Cierra el job. Con 'failed' y ninguna generación buena, reembolsa todo lo
 * cobrado. Los jobs de imagen NO se cierran al tener éxito: quedan abiertos su
 * ventana de retries para que regenerar no vuelva a cobrar.
 */
export const finishJob = (
  client: SupabaseClient,
  jobId: string,
  status: 'succeeded' | 'failed',
  error?: string,
  providerCostCents?: number,
): Promise<JobFinished> =>
  rpc(client, 'finish_render_job', {
    p_job_id: jobId,
    p_status: status,
    p_error: error ?? null,
    p_provider_cost_cents: providerCostCents ?? null,
  });

/** Precio y saldo, para que la UI avise antes de que el usuario arme el render. */
export const quote = (client: SupabaseClient, action: CreditAction): Promise<CreditQuote> =>
  rpc(client, 'credits_quote', { p_action: action });

/** Cierra un job sin dejar que su error tape el error original. */
const quietly = async (p: Promise<unknown>): Promise<void> => {
  try {
    await p;
  } catch (err) {
    console.error('No se pudo cerrar el job de créditos:', err);
  }
};

// ── Orquestación del caso síncrono (render de imagen) ───────────────────────

export interface WithCreditsOptions {
  client: SupabaseClient;
  action: CreditAction;
  /** Job abierto sobre el que se está reintentando. Si falta, se abre uno nuevo. */
  jobId?: string;
  params?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface WithCreditsResult<T> {
  value: T;
  jobId: string;
  attempt: number;
  attemptsLeft: number;
  extraCharged: number;
  creditsAvailable: number;
}

/**
 * Cobra, genera y liquida. Sirve para lo que cabe en un request HTTP (el render
 * de imagen); el video se arma a mano porque su generación abarca dos requests
 * (start + polling de status).
 *
 * Si `generate` falla: se libera el intento y, cuando el job era nuevo, se
 * reembolsa completo. Un fallo del proveedor no le cuesta créditos al usuario.
 */
export async function withCredits<T>(
  opts: WithCreditsOptions,
  generate: () => Promise<T>,
): Promise<WithCreditsResult<T>> {
  const { client, action, jobId, params = {}, idempotencyKey } = opts;

  const isRetry = Boolean(jobId);
  const job = isRetry
    ? null
    : await startJob(client, action, params, idempotencyKey);
  const activeJobId = job?.job_id ?? jobId!;

  const attempt = await registerAttempt(client, activeJobId);

  let value: T;
  try {
    value = await generate();
  } catch (err: any) {
    const message = err?.message ?? 'Error del proveedor.';
    await quietly(settleAttempt(client, activeJobId, false, message));
    // El job nuevo que falla en su primer intento no deja nada aprovechable:
    // se cierra y se devuelve el cobro completo. En un retry no se toca, porque
    // el usuario ya tiene resultados buenos de ese mismo job.
    if (!isRetry) await quietly(finishJob(client, activeJobId, 'failed', message));
    throw err;
  }

  const settled = await settleAttempt(client, activeJobId, true);

  return {
    value,
    jobId: activeJobId,
    attempt: attempt.attempt,
    attemptsLeft: settled.attempts_left,
    extraCharged: attempt.extra_charged,
    creditsAvailable: settled.credits_available,
  };
}

// ── Cuenta del usuario (plan, saldo, precios) ───────────────────────────────

export interface AccountPlan {
  id: string;
  name: string;
  kind: string;
  credits: number;
  price_mxn_cents: number;
  price_usd_cents: number;
}

export interface Account {
  email: string | null;
  full_name: string | null;
  company: string | null;
  avatar_url: string | null;
  role: string;
  plan: AccountPlan | null;
  plan_status: string;
  credits_available: number;
  cycle_credits_total: number;
  cycle_credits_remaining: number;
  topup_credits: number;
  cycle_ends_at: string | null;
  suspended: boolean;
  prices: Array<{
    action: CreditAction;
    label: string;
    credits: number;
    included_attempts: number;
    extra_attempt_credits: number;
  }>;
}

const PROFILE_COLUMNS =
  'email, full_name, company, avatar_url, role, plan_status, credits_available, ' +
  'cycle_credits_total, cycle_credits_remaining, topup_credits, cycle_ends_at, ' +
  'suspended_at, plan:plans(id, name, kind, credits, price_mxn_cents, price_usd_cents)';

const readProfile = async (client: SupabaseClient) => {
  const { data, error } = await client.from('profiles').select(PROFILE_COLUMNS).maybeSingle();
  if (error) throw error;
  return data;
};

/** Plan, saldo y tarifario del usuario autenticado (para el header y la UI). */
export async function getAccount(client: SupabaseClient): Promise<Account> {
  const [profileRow, { data: prices, error: pricesErr }] = await Promise.all([
    readProfile(client),
    client
      .from('credit_prices')
      .select('action, label, credits, included_attempts, extra_attempt_credits')
      .eq('active', true)
      .order('credits'),
  ]);

  if (pricesErr) throw pricesErr;

  let profile = profileRow;
  if (!profile) {
    // La cuenta existe en auth pero no tiene perfil: se dio de alta antes de
    // correr la migración, o el trigger no pudo correr. Se crea a demanda en
    // vez de dejar al usuario con un 409 permanente.
    const { error: ensureErr } = await client.rpc('ensure_profile');
    if (ensureErr) {
      const credit = asCreditError(ensureErr.message ?? '');
      if (credit) throw credit;
      throw new Error(`No se pudo preparar la cuenta: ${ensureErr.message}`);
    }
    profile = await readProfile(client);
  }
  if (!profile) {
    throw new CreditError('PROFILE_NOT_FOUND', 'PROFILE_NOT_FOUND: la cuenta no tiene perfil de cobro.');
  }

  const row = profile as any;
  return {
    email: row.email,
    full_name: row.full_name,
    company: row.company,
    avatar_url: row.avatar_url,
    role: row.role,
    plan: Array.isArray(row.plan) ? (row.plan[0] ?? null) : (row.plan ?? null),
    plan_status: row.plan_status,
    credits_available: row.credits_available,
    cycle_credits_total: row.cycle_credits_total,
    cycle_credits_remaining: row.cycle_credits_remaining,
    topup_credits: row.topup_credits,
    cycle_ends_at: row.cycle_ends_at,
    suspended: row.suspended_at !== null,
    prices: (prices ?? []) as Account['prices'],
  };
}
