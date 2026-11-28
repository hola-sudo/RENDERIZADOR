

// Declare a global interface for window.aistudio
// The 'window.aistudio' object is assumed to be globally provided by the AI Studio environment,
// so a manual declaration here is removed to prevent type conflicts and "identical modifiers" errors.

export enum LightingType {
  Day = 'day',
  Sunset = 'sunset',
  Night = 'night',
}

// Modelo de imagen para el render final. El backend traduce la clave al ID de Gemini.
export type RenderModel = 'standard' | 'pro';

// Solo Estándar: la opción Pro se retiró de la interfaz (el backend sigue
// aceptando 'pro' si alguna vez se vuelve a ofrecer).
export const RENDER_MODEL_OPTIONS: { value: RenderModel; label: string }[] = [
  { value: 'standard', label: 'Estándar — rápido (Nano Banana 2)' },
];

// Resolución del render final.
export type RenderSize = '2K' | '4K';

export const RENDER_SIZE_OPTIONS: { value: RenderSize; label: string }[] = [
  { value: '2K', label: '2K' },
  { value: '4K', label: '4K — máxima resolución' },
];

// Movimiento de cámara para la transición de video (Start Frame -> End Frame).
export type CameraMovement = 'dolly_in' | 'dolly_out' | 'zoom_in' | 'zoom_out' | 'pan_left' | 'pan_right';

export const CAMERA_MOVEMENT_OPTIONS: { value: CameraMovement; label: string }[] = [
  { value: 'dolly_in', label: 'Dolly In — la cámara avanza hacia la escena' },
  { value: 'dolly_out', label: 'Dolly Out — la cámara retrocede desde la escena' },
  { value: 'zoom_in', label: 'Zoom In — acercamiento óptico' },
  { value: 'zoom_out', label: 'Zoom Out — alejamiento óptico' },
  { value: 'pan_left', label: 'Pan Izquierda — barrido horizontal' },
  { value: 'pan_right', label: 'Pan Derecha — barrido horizontal' },
];

// Estado del proceso aparte de upscaling (null = nunca se pidió).
export type UpscaleStatus = 'processing' | 'done' | 'error';

export interface VideoRenderItem {
  id: string;
  url: string | null;
  start_description: string | null;
  camera_movement: string | null;
  duration_seconds: number | null;
  resolution: string | null;
  upscaled_url: string | null;
  upscale_resolution: string | null;
  upscale_status: UpscaleStatus | null;
  upscale_error: string | null;
  created_at: string;
}

export interface ImagePart {
  inlineData: {
    data: string;
    mimeType: string;
  };
}

// New interface for saving/loading lighting configurations
export interface LightingConfig {
  lightingType: LightingType;
  advancedLightingInstructions: string;
  colorTemperature: 'warm' | 'neutral' | 'cool' | 'golden';
  exposureCompensation: 'standard' | 'brighter' | 'darker' | 'very_bright' | 'very_dark';
  contrastEnhancement: 'natural' | 'enhanced' | 'soft' | 'high_contrast' | 'low_contrast';
}
// ── Plan y créditos ─────────────────────────────────────────────────────────
// Espejo de lo que devuelve GET /api/me. Los precios vienen de la tabla
// credit_prices, no de constantes aquí: si el equipo cambia lo que cuesta un
// video, la UI lo refleja sin recompilar.

export interface AccountPlan {
  id: string;
  name: string;
  kind: 'trial' | 'subscription' | 'pack' | string;
  credits: number;
  price_mxn_cents: number;
  price_usd_cents: number;
}

export interface CreditPrice {
  action: string;
  label: string;
  credits: number;
  included_attempts: number;   // generaciones que ya paga el precio
  extra_attempt_credits: number;
}

export interface Account {
  email: string | null;
  full_name: string | null;
  company: string | null;
  role: string;
  plan: AccountPlan | null;
  plan_status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'paused' | string;
  credits_available: number;
  cycle_credits_total: number;
  cycle_credits_remaining: number;
  topup_credits: number;
  cycle_ends_at: string | null;
  suspended: boolean;
  prices: CreditPrice[];
}

/** Clave de precio del render según modelo y resolución (igual que el backend). */
export const imageCreditAction = (model: RenderModel, size: RenderSize): string =>
  `image_${model}_${size.toLowerCase()}`;
