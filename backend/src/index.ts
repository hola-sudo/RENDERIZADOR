import 'dotenv/config'; // Carga .env en local; en Render las vars vienen del panel.
import express from 'express';
import cors from 'cors';
import { requireAuth, createUserClient, createServiceClient, type AuthedRequest } from './auth.js';
import {
  detectSceneElements,
  generateSingleRender,
  LightingType,
  type ImageInput,
} from './gemini.js';
import { saveRender, listRenders } from './renders.js';
import { generateVideoTransition, checkVideoGeneration } from './videoProviders.js';
import {
  saveVideoRender,
  listVideoRenders,
  getVideoRender,
  createSourceUrl,
  createPlaybackUrl,
  markUpscaleStarted,
  markUpscaleFailed,
  saveUpscaledVideo,
} from './videoRenders.js';
import { upscaleVideo, checkVideoUpscale, type UpscaleResolution } from './videoUpscaler.js';
import {
  CreditError,
  ProviderError,
  finishJob,
  getAccount,
  imageAction,
  quote,
  registerAttempt,
  settleAttempt,
  startJob,
  withCredits,
  type CreditAction,
  type CreditCode,
} from './credits.js';

const app = express();

// ── Errores ─────────────────────────────────────────────────────────────────
// Un "no te quedan créditos" no es un 500: el front necesita distinguirlo para
// mandar al usuario a comprar en vez de decirle "error interno".
const CREDIT_STATUS: Record<CreditCode, number> = {
  INSUFFICIENT_CREDITS: 402,
  ACCOUNT_SUSPENDED: 403,
  JOB_EXPIRED: 409,
  JOB_CLOSED: 409,
  JOB_NOT_FOUND: 409,
  PROFILE_NOT_FOUND: 409,
  NOT_AUTHENTICATED: 401,
  UNKNOWN_PLAN: 400,
  UNKNOWN_ACTION: 500,
  INVALID_STATUS: 500,
};

// Los 409 le dicen al front lo mismo: ese job ya no sirve, abre uno nuevo
// (y entonces sí se cobra).
const CREDIT_MESSAGE: Partial<Record<CreditCode, string>> = {
  INSUFFICIENT_CREDITS: 'No te quedan créditos suficientes para esta acción.',
  ACCOUNT_SUSPENDED: 'Tu cuenta está suspendida. Escríbenos para reactivarla.',
  JOB_EXPIRED: 'Ya pasó la ventana de retries de este render. Genera uno nuevo.',
  JOB_CLOSED: 'Este render ya se cerró. Genera uno nuevo.',
  JOB_NOT_FOUND: 'No encontramos el render que intentas repetir. Genera uno nuevo.',
  PROFILE_NOT_FOUND: 'Tu cuenta todavía no tiene un plan asignado.',
};

const sendError = (res: express.Response, err: any) => {
  if (err instanceof CreditError) {
    return res.status(CREDIT_STATUS[err.code] ?? 500).json({
      error: CREDIT_MESSAGE[err.code] ?? err.message,
      code: err.code,
      detail: err.message,
    });
  }
  if (err instanceof ProviderError) {
    return res.status(502).json({ error: err.message, code: 'PROVIDER_ERROR' });
  }
  res.status(500).json({ error: err?.message ?? 'Error interno.' });
};

// Las imágenes en base64 pesan; subimos el límite del body.
app.use(express.json({ limit: '25mb' }));
app.use(
  cors({
    origin: process.env.FRONTEND_ORIGIN?.split(',') ?? '*',
  }),
);

// Health check (Render lo usa para saber que el servicio está vivo).
app.get('/health', (_req, res) => res.json({ ok: true }));

// ── Cuenta y créditos ───────────────────────────────────────────────────────

// Plan, saldo y tarifario del usuario. El front lo pide al cargar para pintar
// los créditos en el header y poder avisar antes de generar.
app.get('/api/me', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const client = createUserClient(req.accessToken!);
    res.json(await getAccount(client));
  } catch (err: any) {
    sendError(res, err);
  }
});

// Cuánto cuesta una acción y si al usuario le alcanza.
app.get('/api/credits/quote', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const action = req.query.action as CreditAction;
    if (!action) return res.status(400).json({ error: 'Falta el parámetro action.' });
    const client = createUserClient(req.accessToken!);
    res.json(await quote(client, action));
  } catch (err: any) {
    sendError(res, err);
  }
});

// Analiza la escena de SketchUp -> descripción editable por el usuario.
app.post('/api/detect-scene', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const images = (req.body?.images ?? []) as ImageInput[];
    if (!Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ error: 'Falta la imagen de SketchUp.' });
    }
    const description = await detectSceneElements(images);
    res.json({ description });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? 'Error interno.' });
  }
});

// Genera el render fotorrealista final.
//
// Cobro: sin `jobId` esto es un render nuevo y se cobra; con `jobId` es un
// retry del mismo render y entra en los intentos que ese cobro ya incluye.
// Es el front el que distingue los dos casos (botón "Generar" vs "Regenerar"):
// si no mandara el jobId, cada retry abriría un job nuevo y cobraría de más.
app.post('/api/render', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const {
      sketchupImage,
      referenceImages,
      sceneDescription,
      lightingType,
      colorTemperature,
      contrastEnhancement,
      renderModel,
      renderSize,
      jobId,
      idempotencyKey,
    } = req.body ?? {};

    if (!sketchupImage?.data) {
      return res.status(400).json({ error: 'Falta la imagen de SketchUp.' });
    }

    const model = renderModel === 'pro' ? 'pro' : 'standard';
    const size = renderSize === '4K' ? '4K' : '2K';
    const client = createUserClient(req.accessToken!);

    const run = await withCredits(
      {
        client,
        action: imageAction(model, size),
        jobId: typeof jobId === 'string' && jobId ? jobId : undefined,
        idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
        params: {
          renderModel: model,
          renderSize: size,
          lightingType: lightingType ?? 'day',
          colorTemperature: colorTemperature ?? 'neutral',
          contrastEnhancement: contrastEnhancement ?? 'natural',
        },
      },
      async () => {
        const result = await generateSingleRender({
          sketchupImage,
          referenceImages: Array.isArray(referenceImages) ? referenceImages : [],
          sceneDescription: sceneDescription ?? '',
          lightingType: (lightingType as LightingType) ?? LightingType.Day,
          colorTemperature: colorTemperature ?? 'neutral',
          contrastEnhancement: contrastEnhancement ?? 'natural',
          renderModel: model,
          renderSize: size,
        });
        // Un fallo del proveedor libera el intento y reembolsa (ver withCredits).
        if (result.error || !result.url) {
          throw new ProviderError(result.error ?? 'El modelo no devolvió una imagen.');
        }
        return result.url;
      },
    );

    // Guarda en el historial. No-fatal: si falla, el render igual se devuelve
    // (ya se pagó; perder la imagen por un error de Storage sería peor).
    try {
      await saveRender(client, req.userId!, run.value, {
        sceneDescription: sceneDescription ?? '',
        lightingType: lightingType ?? 'day',
        colorTemperature: colorTemperature ?? 'neutral',
        contrastEnhancement: contrastEnhancement ?? 'natural',
        renderSize: size,
        renderModel: model,
        jobId: run.jobId,
        attemptNumber: run.attempt,
      });
    } catch (saveErr) {
      console.warn('No se pudo guardar el render en el historial:', saveErr);
    }

    res.json({
      url: run.value,
      jobId: run.jobId,
      attempt: run.attempt,
      attemptsLeft: run.attemptsLeft,
      extraCharged: run.extraCharged,
      creditsAvailable: run.creditsAvailable,
    });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Historial de renders del usuario.
app.get('/api/renders', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const client = createUserClient(req.accessToken!);
    const renders = await listRenders(client);
    res.json({ renders });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? 'Error interno.' });
  }
});

// ── Video de transición (Gemini Omni Flash) ─────────────────────────────────
const CAMERA_MOVEMENTS = ['dolly_in', 'dolly_out', 'zoom_in', 'zoom_out', 'pan_left', 'pan_right'] as const;
type CameraMovement = (typeof CAMERA_MOVEMENTS)[number];

const CAMERA_MOVEMENT_INSTRUCTIONS: Record<CameraMovement, string> = {
  dolly_in: 'Slow cinematic dolly-in: the camera moves smoothly forward into the scene.',
  dolly_out: 'Slow cinematic dolly-out: the camera pulls back smoothly from the scene.',
  zoom_in: 'Smooth optical zoom-in, gradually magnifying the center of the frame.',
  zoom_out: 'Smooth optical zoom-out, gradually revealing more of the scene.',
  pan_left: 'Smooth horizontal camera pan to the left.',
  pan_right: 'Smooth horizontal camera pan to the right.',
};

const buildVideoPrompt = (movement: CameraMovement, sceneDescription: string): string => `
Photorealistic architectural/event rendering video transition connecting the start frame to the end frame.
${CAMERA_MOVEMENT_INSTRUCTIONS[movement]}

CRITICAL: Maintain strict visual continuity between both frames. Do NOT alter materials, textures, colors or geometry. Do NOT add or remove any objects. No hallucinated elements.
${sceneDescription.trim() ? `Scene materials and constraints to respect exactly: ${sceneDescription.trim()}` : ''}

The motion must be smooth, natural and high-fidelity, like a real architectural walkthrough camera move.
`.trim();

// Arranca la generación de video. Responde rápido con el id de la interacción;
// el cliente hace polling en /api/video/status hasta que termine (puede tardar minutos).
//
// Cobro: el video se reserva aquí y se liquida en /api/video/status, porque su
// generación no cabe en un request. Si el arranque falla, se reembolsa solo.
// El video no trae retries incluidos: regenerarlo es un video nuevo.
app.post('/api/video/start', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const { startFrame, endFrame, cameraMovement, sceneDescription, idempotencyKey } = req.body ?? {};
    if (!startFrame?.data || !endFrame?.data) {
      return res.status(400).json({ error: 'Faltan el Start Frame y/o el End Frame.' });
    }
    const movement: CameraMovement = CAMERA_MOVEMENTS.includes(cameraMovement) ? cameraMovement : 'dolly_in';
    const prompt = buildVideoPrompt(movement, sceneDescription ?? '');

    const client = createUserClient(req.accessToken!);
    const job = await startJob(
      client,
      'video_1080p',
      { cameraMovement: movement, resolution: '1080p', durationSeconds: 8 },
      typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
    );
    const attempt = await registerAttempt(client, job.job_id);

    let operationName: string;
    try {
      // Siempre 1080p. El 4K se obtiene después con el upscaler (/api/video/upscale/*).
      ({ operationName } = await generateVideoTransition('gemini-omni', {
        startFrame,
        endFrame,
        prompt,
      }));
    } catch (startErr: any) {
      const message = startErr?.message ?? 'No se pudo iniciar la generación del video.';
      await settleAttempt(client, job.job_id, false, message).catch(() => {});
      await finishJob(client, job.job_id, 'failed', message).catch(() => {});
      throw new ProviderError(message);
    }

    res.json({
      operationName,
      jobId: job.job_id,
      creditsCharged: job.credits_charged,
      creditsAvailable: attempt.credits_available,
    });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Consulta el estado de la generación. Cuando termina, guarda el video en
// Storage/DB y devuelve la URL firmada.
//
// `jobId` es el que devolvió /api/video/start: aquí se liquida el cobro. Si el
// modelo falló, el reembolso es automático.
app.get('/api/video/status', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const operationName = req.query.operation as string;
    if (!operationName) return res.status(400).json({ error: 'Falta el parámetro operation.' });
    const jobId = (req.query.jobId as string) || null;

    const client = createUserClient(req.accessToken!);

    const failJob = async (message: string) => {
      if (!jobId) return;
      await settleAttempt(client, jobId, false, message).catch(() => {});
      await finishJob(client, jobId, 'failed', message).catch(() => {});
    };

    const result = await checkVideoGeneration(operationName);
    if (!result.done) return res.json({ done: false });
    if (result.error) {
      await failJob(result.error);
      return res.json({ done: true, error: result.error, refunded: Boolean(jobId) });
    }
    if (!result.buffer) {
      const message = 'El modelo no devolvió contenido de video.';
      await failJob(message);
      return res.json({ done: true, error: message, refunded: Boolean(jobId) });
    }

    const cameraMovement = (req.query.cameraMovement as string) ?? '';
    const sceneDescription = (req.query.sceneDescription as string) ?? '';

    if (jobId) await settleAttempt(client, jobId, true);

    const record = await saveVideoRender(client, req.userId!, result.buffer, result.mimeType || 'video/mp4', {
      startDescription: sceneDescription,
      cameraMovement,
      durationSeconds: 8,
      jobId: jobId ?? undefined,
    });

    // El video no lleva retries incluidos, así que su job se cierra aquí.
    const finished = jobId ? await finishJob(client, jobId, 'succeeded').catch(() => null) : null;

    res.json({
      done: true,
      url: record.url,
      videoRenderId: record.id,
      creditsAvailable: finished?.credits_available,
    });
  } catch (err: any) {
    sendError(res, err);
  }
});

// ── Upscaling de video (proceso aparte) ─────────────────────────────────────
// El video generado siempre queda en 1080p. Subirlo a 4K es un segundo paso
// explícito sobre un video YA guardado: no toca la generación ni se cobra si
// el usuario no lo pide. Mismo patrón start/status porque también tarda minutos.
const UPSCALE_RESOLUTIONS = ['1080p', '4k'] as const;

app.post('/api/video/upscale/start', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const { videoRenderId, targetResolution } = req.body ?? {};
    if (!videoRenderId || typeof videoRenderId !== 'string') {
      return res.status(400).json({ error: 'Falta el id del video a escalar.' });
    }
    const resolution: UpscaleResolution = UPSCALE_RESOLUTIONS.includes(targetResolution)
      ? targetResolution
      : '4k';

    const client = createUserClient(req.accessToken!);
    const record = await getVideoRender(client, videoRenderId);
    if (!record) return res.status(404).json({ error: 'No se encontró el video.' });
    if (record.upscaled_video_path) {
      return res.status(409).json({ error: 'Este video ya tiene una versión escalada.' });
    }

    // Idempotente: si ya hay un upscaling en curso (el usuario cerró la pestaña
    // y volvió), devolvemos esa misma predicción —y su mismo job— en vez de
    // arrancar y cobrar una segunda.
    if (record.upscale_status === 'processing' && record.upscale_operation) {
      return res.json({
        predictionId: record.upscale_operation,
        targetResolution: record.upscale_resolution ?? resolution,
        jobId: record.upscale_job_id,
        resumed: true,
      });
    }

    // Se cobra antes de lanzar la predicción: Replicate cobra por segundo de
    // video, así que no queremos arrancarla sin saber si el usuario puede pagarla.
    const job = await startJob(client, 'video_upscale_4k', { videoRenderId, targetResolution: resolution });
    const attempt = await registerAttempt(client, job.job_id);

    const failJob = async (message: string) => {
      await settleAttempt(client, job.job_id, false, message).catch(() => {});
      await finishJob(client, job.job_id, 'failed', message).catch(() => {});
    };

    // Replicate descarga el origen por HTTP, así que necesita una URL firmada.
    let sourceUrl: string;
    try {
      sourceUrl = await createSourceUrl(client, record.video_path);
    } catch (urlErr: any) {
      await failJob(urlErr?.message ?? 'No se pudo firmar la URL del video.');
      throw urlErr;
    }

    let predictionId: string;
    try {
      ({ predictionId } = await upscaleVideo('topaz', { videoUrl: sourceUrl, targetResolution: resolution }));
    } catch (startErr: any) {
      const message = startErr?.message ?? 'No se pudo iniciar el upscaling.';
      await failJob(message);
      await markUpscaleFailed(client, videoRenderId, message).catch(() => {});
      throw new ProviderError(message);
    }

    await markUpscaleStarted(client, videoRenderId, predictionId, resolution, job.job_id);
    res.json({
      predictionId,
      targetResolution: resolution,
      jobId: job.job_id,
      creditsCharged: job.credits_charged,
      creditsAvailable: attempt.credits_available,
    });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Consulta el estado del upscaling. Cuando termina, sube el video escalado a
// Storage junto al original y devuelve su URL firmada.
//
// El job de créditos se lee de la fila del video (upscale_job_id), así que el
// front no tiene que acarrearlo en el polling.
app.get('/api/video/upscale/status', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const predictionId = req.query.operation as string;
    const videoRenderId = req.query.videoRenderId as string;
    if (!predictionId) return res.status(400).json({ error: 'Falta el parámetro operation.' });
    if (!videoRenderId) return res.status(400).json({ error: 'Falta el parámetro videoRenderId.' });

    const client = createUserClient(req.accessToken!);

    // Si el 4K ya se guardó (p. ej. dos pestañas polleando), devuélvelo tal cual
    // en vez de volver a descargar y subir una copia.
    const existing = await getVideoRender(client, videoRenderId);
    if (!existing) return res.status(404).json({ error: 'No se encontró el video.' });
    if (existing.upscaled_video_path) {
      const url = await createPlaybackUrl(client, existing.upscaled_video_path);
      return res.json({ done: true, url, resolution: existing.upscale_resolution });
    }

    const jobId = existing.upscale_job_id;
    const failJob = async (message: string) => {
      if (!jobId) return;
      await settleAttempt(client, jobId, false, message).catch(() => {});
      await finishJob(client, jobId, 'failed', message).catch(() => {});
    };

    const result = await checkVideoUpscale(predictionId);
    if (!result.done) return res.json({ done: false });

    if (result.error) {
      await failJob(result.error);
      await markUpscaleFailed(client, videoRenderId, result.error).catch(() => {});
      return res.json({ done: true, error: result.error, refunded: Boolean(jobId) });
    }
    if (!result.buffer) {
      const message = 'El upscaler no devolvió contenido de video.';
      await failJob(message);
      await markUpscaleFailed(client, videoRenderId, message).catch(() => {});
      return res.json({ done: true, error: message, refunded: Boolean(jobId) });
    }

    if (jobId) await settleAttempt(client, jobId, true);

    const updated = await saveUpscaledVideo(
      client,
      req.userId!,
      videoRenderId,
      result.buffer,
      result.mimeType || 'video/mp4',
      existing.upscale_resolution ?? '4k',
    );

    const finished = jobId ? await finishJob(client, jobId, 'succeeded').catch(() => null) : null;

    res.json({
      done: true,
      url: updated.upscaled_url,
      resolution: updated.upscale_resolution,
      creditsAvailable: finished?.credits_available,
    });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Historial de videos del usuario.
app.get('/api/video-renders', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const client = createUserClient(req.accessToken!);
    const videos = await listVideoRenders(client);
    res.json({ videos });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? 'Error interno.' });
  }
});

// ── Administración ──────────────────────────────────────────────────────────
// Puente hasta que exista el webhook de pagos: permite cobrar hoy por fuera
// (transferencia, OXXO, link de pago) y activar la cuenta a mano. Solo lo usa
// un usuario con role='admin' en profiles, que se pone desde el dashboard de
// Supabase — no hay forma de volverse admin desde la plataforma.
const requireAdmin = async (req: AuthedRequest, res: express.Response, next: express.NextFunction) => {
  try {
    const client = createUserClient(req.accessToken!);
    const { data, error } = await client.from('profiles').select('role').maybeSingle();
    if (error) throw error;
    if (data?.role !== 'admin') {
      return res.status(403).json({ error: 'Necesitas permisos de administrador.' });
    }
    next();
  } catch (err: any) {
    sendError(res, err);
  }
};

// Activa (o renueva) el plan de un usuario y le abona sus créditos.
app.post('/api/admin/apply-plan', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
  try {
    const { userId, planId, amountCents, note } = req.body ?? {};
    if (!userId || !planId) {
      return res.status(400).json({ error: 'Faltan userId y/o planId.' });
    }

    // Una activación manual por usuario y plan al día: evita que un doble envío
    // del formulario le regale un mes.
    const idempotencyKey = `manual:${userId}:${planId}:${new Date().toISOString().slice(0, 10)}`;
    const service = createServiceClient();

    const { data, error } = await service.rpc('apply_plan_purchase', {
      p_user_id: userId,
      p_plan_id: planId,
      p_idempotency_key: idempotencyKey,
      p_metadata: { note: note ?? null, applied_by: req.userId },
    });
    if (error) throw new Error(error.message);

    // Queda registrada la venta aunque el cobro haya sido por fuera.
    await service.from('payments').insert({
      user_id: userId,
      provider: 'manual',
      provider_payment_id: idempotencyKey,
      plan_id: planId,
      amount_cents: Number(amountCents) || 0,
      status: 'paid',
      paid_at: new Date().toISOString(),
      raw: { note: note ?? null, applied_by: req.userId },
    });

    res.json(data);
  } catch (err: any) {
    sendError(res, err);
  }
});

// Cortesías y correcciones. Negativo para quitar créditos.
app.post('/api/admin/adjust-credits', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
  try {
    const { userId, credits, note } = req.body ?? {};
    if (!userId || typeof credits !== 'number' || !Number.isInteger(credits)) {
      return res.status(400).json({ error: 'Faltan userId y/o credits (entero).' });
    }
    const service = createServiceClient();
    const { data, error } = await service.rpc('admin_adjust_credits', {
      p_user_id: userId,
      p_credits: credits,
      p_note: note ?? `Ajuste manual por ${req.userId}`,
    });
    if (error) throw new Error(error.message);
    res.json({ credits_available: data });
  } catch (err: any) {
    sendError(res, err);
  }
});

const port = Number(process.env.PORT) || 8080;
app.listen(port, () => {
  console.log(`Backend escuchando en http://localhost:${port}`);
});
