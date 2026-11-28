import { supabase, API_BASE_URL } from './supabaseClient';
import {
  LightingType,
  type Account,
  type CameraMovement,
  type RenderModel,
  type RenderSize,
  type VideoRenderItem,
} from '../types';

/**
 * Error del backend con su código. Importa distinguirlos: un 402
 * (INSUFFICIENT_CREDITS) manda al usuario a comprar créditos, mientras que un
 * 409 (JOB_EXPIRED / JOB_CLOSED) solo significa que su ventana de retries ya
 * cerró y el siguiente render se cobra aparte.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const isOutOfCredits = (err: unknown): boolean =>
  err instanceof ApiError && err.code === 'INSUFFICIENT_CREDITS';

/** El job de retries ya no sirve: el siguiente intento abre (y cobra) uno nuevo. */
export const isStaleJob = (err: unknown): boolean =>
  err instanceof ApiError &&
  (err.code === 'JOB_EXPIRED' || err.code === 'JOB_CLOSED' || err.code === 'JOB_NOT_FOUND');

// Convierte un File a base64 SIN el prefijo "data:...;base64," (lo que espera el backend).
const fileToBase64 = (file: File): Promise<{ data: string; mimeType: string }> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        resolve({ data: reader.result.split(',')[1], mimeType: file.type });
      } else {
        reject(new Error('No se pudo leer el archivo.'));
      }
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

// Devuelve el header de autorización con el token de sesión de Supabase.
const authHeader = async (): Promise<Record<string, string>> => {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('No hay sesión activa. Inicia sesión de nuevo.');
  return { Authorization: `Bearer ${session.access_token}` };
};

// POST autenticado al backend.
const authedPost = async (path: string, body: unknown) => {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeader()) },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.error ?? `Error ${res.status}`, json.code, res.status);
  return json;
};

// GET autenticado al backend.
const authedGet = async (path: string) => {
  const res = await fetch(`${API_BASE_URL}${path}`, { headers: await authHeader() });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.error ?? `Error ${res.status}`, json.code, res.status);
  return json;
};

// ── Cuenta y créditos ───────────────────────────────────────────────────────

/** Plan, saldo y tarifario del usuario. */
export const getAccount = async (): Promise<Account> => authedGet('/api/me');

/** Analiza la escena de SketchUp vía backend y devuelve la descripción. */
export const detectSceneElements = async (
  originalImages: File[],
  onProgress?: (message: string) => void,
): Promise<string> => {
  onProgress?.('Identificando elementos...');
  const images = await Promise.all(originalImages.map(fileToBase64));
  const json = await authedPost('/api/detect-scene', { images });
  return json.description ?? 'No description available.';
};

export interface RenderOutcome {
  url: string | null;
  error: string | null;
  /** Código del backend cuando el error no es del modelo (saldo, job vencido). */
  code?: string;
  /** Job que pagó este render; mándalo de vuelta para que el retry no cobre. */
  jobId?: string;
  attempt?: number;
  attemptsLeft?: number;
  extraCharged?: number;
  creditsAvailable?: number;
}

/**
 * Genera el render fotorrealista vía backend (Gemini).
 *
 * `jobId` es lo que separa un render nuevo de un retry: con jobId, el intento
 * entra en los que el cobro original ya incluye; sin él, se abre y se cobra un
 * render nuevo.
 */
export const generateSingleRender = async (
  sketchupImage: File,
  sceneDescription: string,
  referenceImages: File[],
  lightingType: LightingType,
  _advancedLightingInstructions: string,
  colorTemperature: string,
  _exposureCompensation: string,
  contrastEnhancement: string,
  renderModel: RenderModel,
  renderSize: RenderSize,
  onProgress: (message: string) => void,
  opts: { jobId?: string | null; idempotencyKey?: string } = {},
): Promise<RenderOutcome> => {
  try {
    onProgress('Preparando imágenes...');
    const [sketchup, references] = await Promise.all([
      fileToBase64(sketchupImage),
      Promise.all(referenceImages.map(fileToBase64)),
    ]);

    onProgress('Generando render fotorrealista...');
    const json = await authedPost('/api/render', {
      sketchupImage: sketchup,
      referenceImages: references,
      sceneDescription,
      lightingType,
      colorTemperature,
      contrastEnhancement,
      renderModel,
      renderSize,
      jobId: opts.jobId ?? undefined,
      idempotencyKey: opts.idempotencyKey,
    });

    return {
      url: json.url ?? null,
      error: null,
      jobId: json.jobId,
      attempt: json.attempt,
      attemptsLeft: json.attemptsLeft,
      extraCharged: json.extraCharged,
      creditsAvailable: json.creditsAvailable,
    };
  } catch (err: any) {
    return {
      url: null,
      error: err.message ?? 'Error desconocido',
      code: err instanceof ApiError ? err.code : undefined,
    };
  }
};

export interface RenderItem {
  id: string;
  url: string | null;
  scene_description: string | null;
  lighting_type: string | null;
  color_temperature: string | null;
  contrast_enhancement: string | null;
  render_size: string | null;
  render_model: string | null;
  created_at: string;
}

/** Trae el historial de renders del usuario. */
export const listRenders = async (): Promise<RenderItem[]> => {
  const json = await authedGet('/api/renders');
  return json.renders ?? [];
};

// ── Video de transición (Gemini Omni Flash) ─────────────────────────────────

/** Sube ambos frames y arranca la generación de video en el backend. Devuelve el id de operación para pollear. */
export const startVideoTransition = async (
  startFrame: File,
  endFrame: File,
  cameraMovement: CameraMovement,
  sceneDescription: string,
  idempotencyKey?: string,
): Promise<{ operationName: string; jobId: string; creditsCharged: number; creditsAvailable: number }> => {
  const [start, end] = await Promise.all([fileToBase64(startFrame), fileToBase64(endFrame)]);
  const json = await authedPost('/api/video/start', {
    startFrame: start,
    endFrame: end,
    cameraMovement,
    sceneDescription,
    idempotencyKey,
  });
  return {
    operationName: json.operationName,
    jobId: json.jobId,
    creditsCharged: json.creditsCharged,
    creditsAvailable: json.creditsAvailable,
  };
};

const checkVideoStatusOnce = async (
  operationName: string,
  cameraMovement: CameraMovement,
  sceneDescription: string,
  jobId?: string,
): Promise<{
  done: boolean;
  url?: string | null;
  videoRenderId?: string;
  error?: string;
  refunded?: boolean;
  creditsAvailable?: number;
}> => {
  const params = new URLSearchParams({ operation: operationName, cameraMovement, sceneDescription });
  // El cobro del video se liquida en el status: sin el jobId no habría dónde
  // reembolsar si el modelo falla.
  if (jobId) params.set('jobId', jobId);
  return authedGet(`/api/video/status?${params.toString()}`);
};

/** Hace polling cada ~10s hasta que la generación termine (puede tardar hasta 6 minutos). */
export const pollVideoUntilDone = async (
  operationName: string,
  cameraMovement: CameraMovement,
  sceneDescription: string,
  onProgress?: (message: string) => void,
  jobId?: string,
): Promise<{
  url: string | null;
  videoRenderId: string | null;
  error: string | null;
  refunded?: boolean;
  creditsAvailable?: number;
}> => {
  const startedAt = Date.now();
  for (;;) {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    onProgress?.(`Generando video... (${elapsed}s, puede tardar hasta 6 minutos)`);
    const status = await checkVideoStatusOnce(operationName, cameraMovement, sceneDescription, jobId);
    if (status.done) {
      return status.error
        ? { url: null, videoRenderId: null, error: status.error, refunded: status.refunded }
        : {
            url: status.url ?? null,
            videoRenderId: status.videoRenderId ?? null,
            error: null,
            creditsAvailable: status.creditsAvailable,
          };
    }
    await new Promise((resolve) => setTimeout(resolve, 10000));
  }
};

// ── Upscaling de video (proceso aparte, Topaz vía Replicate) ────────────────

export type UpscaleResolution = '1080p' | '4k';

/**
 * Arranca el upscaling de un video YA generado. No vuelve a generar nada: toma
 * el 1080p guardado en el historial y lo manda al upscaler. Devuelve el id de
 * la predicción para pollear.
 */
export const startVideoUpscale = async (
  videoRenderId: string,
  targetResolution: UpscaleResolution = '4k',
): Promise<{ predictionId: string; creditsCharged?: number; creditsAvailable?: number }> => {
  const json = await authedPost('/api/video/upscale/start', { videoRenderId, targetResolution });
  return {
    predictionId: json.predictionId,
    creditsCharged: json.creditsCharged,
    creditsAvailable: json.creditsAvailable,
  };
};

const checkUpscaleStatusOnce = async (
  predictionId: string,
  videoRenderId: string,
): Promise<{ done: boolean; url?: string | null; error?: string; creditsAvailable?: number }> => {
  const params = new URLSearchParams({ operation: predictionId, videoRenderId });
  return authedGet(`/api/video/upscale/status?${params.toString()}`);
};

/** Hace polling cada ~15s hasta que el upscaling termine (puede tardar varios minutos). */
export const pollUpscaleUntilDone = async (
  predictionId: string,
  videoRenderId: string,
  onProgress?: (message: string) => void,
): Promise<{ url: string | null; error: string | null; creditsAvailable?: number }> => {
  const startedAt = Date.now();
  for (;;) {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    onProgress?.(`Escalando video... (${elapsed}s)`);
    const status = await checkUpscaleStatusOnce(predictionId, videoRenderId);
    if (status.done) {
      return status.error
        ? { url: null, error: status.error }
        : { url: status.url ?? null, error: null, creditsAvailable: status.creditsAvailable };
    }
    await new Promise((resolve) => setTimeout(resolve, 15000));
  }
};

/** Atajo: arranca el upscaling y espera a que termine. */
export const upscaleVideoToEnd = async (
  videoRenderId: string,
  onProgress?: (message: string) => void,
  targetResolution: UpscaleResolution = '4k',
): Promise<{ url: string | null; error: string | null; code?: string; creditsAvailable?: number }> => {
  try {
    onProgress?.('Enviando el video al upscaler...');
    const started = await startVideoUpscale(videoRenderId, targetResolution);
    const result = await pollUpscaleUntilDone(started.predictionId, videoRenderId, onProgress);
    return { ...result, creditsAvailable: result.creditsAvailable ?? started.creditsAvailable };
  } catch (err: any) {
    return {
      url: null,
      error: err.message ?? 'Error desconocido al escalar.',
      code: err instanceof ApiError ? err.code : undefined,
    };
  }
};

/** Trae el historial de videos del usuario. */
export const listVideoRenders = async (): Promise<VideoRenderItem[]> => {
  const json = await authedGet('/api/video-renders');
  return json.videos ?? [];
};
