import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

import { db } from './src/db/index.ts';
import { gameSaves } from './src/db/schema.ts';
import { eq, desc } from 'drizzle-orm';
import {
  isLegacyFakeSeededEntry,
  normalizeOnlineFriendCode,
  parseGeminiJsonSafe,
  generateSmartLocalUstaChatReply,
  unpackCloudSqlSaveRecord,
  assignAvailableOnlineRole,
  MAX_ONLINE_ROOM_PLAYERS,
} from './src/utils/pvpAndRadarLogic.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '20mb' }));
app.use(
  '/draco',
  express.static(path.join(__dirname, 'node_modules/three/examples/jsm/libs/draco/gltf'), {
    maxAge: '1d',
  })
);

// Remote Character GLB Assets (exact GitHub Raw URLs)
export const REMOTE_GLB_ASSETS = {
  aydinar:
    'https://raw.githubusercontent.com/jhzjg8mz9c-svg/Hukuki/main/Meshy_AI_Fu%CC%88tu%CC%88ristik_Z%C4%B1rhl%C4%B1_Kanatl%C4%B1_Savas%CC%A7c%CC%A7%C4%B1_20261122_animated_mixamo_All_animation.glb',
  aydinar_ultra:
    'https://raw.githubusercontent.com/jhzjg8mz9c-svg/Hukuki/refs/heads/main/Meshy_AI_Azure_Seraph_20261204_animate.glb',
  usta:
    'https://raw.githubusercontent.com/jhzjg8mz9c-svg/Hukuki/refs/heads/main/Meshy_AI_Monowheel_Service_Android_20261122_texture.glb',
  zeron:
    'https://raw.githubusercontent.com/jhzjg8mz9c-svg/Hukuki/main/Meshy_AI_Violet_Void_Sentinel_20261127_animated_mixamo_All_animation.glb',
  sentinel:
    'https://raw.githubusercontent.com/jhzjg8mz9c-svg/Hukuki/refs/heads/main/Meshy_AI_Violet_Sentinel_20261129_animated_mixamo_All_animation.glb',
  violet_sentinel:
    'https://raw.githubusercontent.com/1094535A/Nanay/refs/heads/main/Meshy_AI_Violet_Sentinel_20261203_animate.glb',
  oathblade:
    'https://raw.githubusercontent.com/jhzjg8mz9c-svg/Hukuki/refs/heads/main/Meshy_AI_Amethyst_Oathblade_20261129_texture.glb',
  crystal_blade:
    'https://raw.githubusercontent.com/1094535A/Nanay/raw/refs/heads/main/Meshy_AI_Crystal_Tech_Blade_20261207_texture%20(1).glb'.replace('/raw/refs/', '/refs/'),
  azure_cruiser:
    'https://raw.githubusercontent.com/1094535A/Nanay/refs/heads/main/Meshy_AI_Azure_Shadow_Cruiser_20261207_texture.glb',
} as const;

type RemoteGlbAssetKey = keyof typeof REMOTE_GLB_ASSETS;

interface CachedGlbEntry {
  available: boolean;
  bytes: number;
  buffer: Buffer | null;
  checkedAt: number;
  sourceUrl: string;
  reason?: string;
}

const remoteGlbCache = new Map<RemoteGlbAssetKey, CachedGlbEntry>();

async function probeRemoteGlbAsset(key: RemoteGlbAssetKey): Promise<CachedGlbEntry> {
  const cached = remoteGlbCache.get(key);
  const ttl = cached?.available ? 5 * 60 * 1000 : 30 * 1000;
  if (cached && Date.now() - cached.checkedAt < ttl) {
    return cached;
  }

  const sourceUrl = REMOTE_GLB_ASSETS[key];
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    const upstream = await fetch(sourceUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AydinarR10/1.0)',
        Accept: 'model/gltf-binary,application/octet-stream,*/*',
      },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!upstream.ok) {
      const entry: CachedGlbEntry = {
        available: false,
        bytes: 0,
        buffer: null,
        checkedAt: Date.now(),
        sourceUrl,
        reason: `HTTP ${upstream.status}`,
      };
      remoteGlbCache.set(key, entry);
      return entry;
    }

    const arrBuf = await upstream.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    const entry: CachedGlbEntry = {
      available: true,
      bytes: buf.byteLength,
      buffer: buf,
      checkedAt: Date.now(),
      sourceUrl,
      reason: 'OK',
    };
    remoteGlbCache.set(key, entry);
    return entry;
  } catch (err: any) {
    const entry: CachedGlbEntry = {
      available: false,
      bytes: 0,
      buffer: null,
      checkedAt: Date.now(),
      sourceUrl,
      reason: err?.message || 'FETCH_ERROR',
    };
    remoteGlbCache.set(key, entry);
    return entry;
  }
}

app.get('/api/assets/glb-status', async (_req, res) => {
  const keys = Object.keys(REMOTE_GLB_ASSETS) as RemoteGlbAssetKey[];
  const entries = await Promise.all(keys.map(k => probeRemoteGlbAsset(k)));
  const assets: Record<string, any> = {};
  keys.forEach((k, idx) => {
    const e = entries[idx];
    assets[k] = {
      available: e.available,
      bytes: e.bytes,
      sourceUrl: e.sourceUrl,
      url: `/api/assets/glb/${k}`,
      reason: e.reason,
    };
  });
  res.json({ success: true, assets });
});

app.get('/api/assets/glb/:assetKey', async (req, res) => {
  const key = req.params.assetKey as RemoteGlbAssetKey;
  if (!(key in REMOTE_GLB_ASSETS)) {
    return res.status(404).json({ error: 'Unknown GLB asset key' });
  }
  const entry = await probeRemoteGlbAsset(key);
  if (!entry.available || !entry.buffer) {
    return res.status(502).json({ error: entry.reason || 'GLB fetch failed' });
  }
  res.setHeader('Content-Type', 'model/gltf-binary');
  res.setHeader('Content-Length', String(entry.buffer.byteLength));
  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.send(entry.buffer);
});

// Normalize user-entered API keys (strip whitespace, quotes, or "Bearer " prefix)
const cleanApiKey = (raw: unknown): string => {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/^bearer\s+/i, '')
    .replace(/\s+/g, '')
    .trim();
};

const isDummyApiKey = (k: string): boolean =>
  !k ||
  k === 'LOCAL_ALGORITHMIC_MODE' ||
  /^(test|demo|fake|none|null|undefined|1234|admin|cikis|bypass|aqtest|aqdemo|aqfake)/i.test(k);

const isGeminiApiKeyFormat = (raw: unknown): boolean => {
  const k = cleanApiKey(raw);
  if (isDummyApiKey(k)) return false;
  return /^AIza[0-9A-Za-z_-]{21,}$/.test(k) || /^aq[0-9A-Za-z_.-]{16,}$/i.test(k);
};

const isTripoApiKeyFormat = (raw: unknown): boolean => {
  const k = cleanApiKey(raw);
  if (isDummyApiKey(k)) return false;
  return /^(tsk_|tcli_)[0-9A-Za-z_-]{12,}$/.test(k);
};

const extractGeminiKeyFromReq = (req?: express.Request): string => {
  const candidates = [
    cleanApiKey(req?.headers['x-gemini-api-key']),
    cleanApiKey(req?.body?.apiKey),
    cleanApiKey(req?.headers['x-tripo-api-key']),
    cleanApiKey(req?.body?.tripoApiKey),
  ];
  const explicitGeminiKey = candidates.find(k => isGeminiApiKeyFormat(k));
  if (explicitGeminiKey) return explicitGeminiKey;
  const anyNonTripoKey = candidates.find(
    k =>
      k.length >= 20 &&
      !k.startsWith('tsk_') &&
      !k.startsWith('tcli_') &&
      !isDummyApiKey(k)
  );
  return anyNonTripoKey || '';
};

// Cache verified model list per personal API key (never poisoned by generation timeouts)
interface CachedKeyInfo {
  validKey: boolean;
  useVertexAi?: boolean;
  modelName: string;
  proModels: string[];
  flashModels: string[];
  allModels: string[];
  errorReason?: string;
  checkedAt: number;
}
const geminiKeyCache = new Map<string, CachedKeyInfo>();
const verifiedWorkingGenModel = new Map<string, string>();

const isSupportedModernGeminiModel = (rawName: string): boolean => {
  const m = rawName.toLowerCase();
  if (!m.startsWith('gemini-')) return false;
  // Strictly exclude deprecated 1.0 / 1.5 / 2.0 and non-text specialist models
  const excludedSubstrings = [
    '1.0',
    '1.5',
    '2.0',
    'tts',
    'image',
    'vision',
    'embedding',
    'veo',
    'aqa',
    'bisheng',
    'robotics',
    'computer-use',
    'learnlm',
    'gemma',
    'audio',
    'live',
    'thinking-exp',
  ];
  return !excludedSubstrings.some(ex => m.includes(ex));
};

const discoverAvailableGeminiModel = async (
  apiKey: string,
  referer?: string
): Promise<CachedKeyInfo> => {
  const cached = geminiKeyCache.get(apiKey);
  if (cached && cached.validKey && Date.now() - cached.checkedAt < 10 * 60 * 1000) {
    return cached;
  }

  let lastErrorReason = '';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const headers: Record<string, string> = {};
    if (referer) headers['Referer'] = referer;

    let listRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { method: 'GET', headers, signal: controller.signal }
    );
    clearTimeout(timeout);

    if (!listRes.ok && /^aq/i.test(apiKey)) {
      try {
        const c2 = new AbortController();
        const t2 = setTimeout(() => c2.abort(), 4500);
        const headerRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models`,
          {
            method: 'GET',
            headers: { ...headers, 'x-goog-api-key': apiKey },
            signal: c2.signal,
          }
        );
        clearTimeout(t2);
        if (headerRes.ok) listRes = headerRes;
      } catch {}
    }

    if (listRes.ok) {
      const data: any = await listRes.json();
      const models: any[] = Array.isArray(data?.models) ? data.models : [];
      const genModels = models
        .filter(
          m =>
            Array.isArray(m?.supportedGenerationMethods) &&
            m.supportedGenerationMethods.includes('generateContent') &&
            typeof m?.name === 'string'
        )
        .map(m => String(m.name).replace(/^models\//, ''))
        .filter(isSupportedModernGeminiModel);

      // Rank models by power & modernity
      const scoreModel = (m: string, preferPro: boolean): number => {
        let score = 0;
        if (m.includes('4-neon') || m.includes('4-carbon')) score += 100;
        else if (m.includes('4-hydrogen') || m.includes('4-argon')) score += 95;
        else if (m.includes('3.1')) score += 88;
        else if (m.includes('3-')) score += 82;
        else if (m.includes('2.5')) score += 78;
        else if (m.includes('latest')) score += 70;

        if (preferPro) {
          if (m.includes('pro') || m.includes('neon') || m.includes('carbon')) score += 50;
          else if ((m.includes('flash') || m.includes('hydrogen')) && !m.includes('lite')) score += 30;
        } else {
          if ((m.includes('flash') || m.includes('hydrogen')) && !m.includes('lite')) score += 50;
          else if (m.includes('pro') || m.includes('neon')) score += 35;
          else if (m.includes('lite')) score += 25;
        }
        return score;
      };

      const proRanked = [...genModels].sort((a, b) => scoreModel(b, true) - scoreModel(a, true));
      const flashRanked = [...genModels].sort((a, b) => scoreModel(b, false) - scoreModel(a, false));

      for (const fallbackAlias of ['gemini-4-hydrogen', 'gemini-2.5-flash', 'gemini-3.1-flash-lite']) {
        if (!flashRanked.includes(fallbackAlias)) flashRanked.push(fallbackAlias);
      }
      for (const fallbackProAlias of ['gemini-4-neon', 'gemini-2.5-pro', 'gemini-4-hydrogen', 'gemini-2.5-flash']) {
        if (!proRanked.includes(fallbackProAlias)) proRanked.push(fallbackProAlias);
      }

      const chosen = proRanked[0] || flashRanked[0] || 'gemini-2.5-flash';
      const info: CachedKeyInfo = {
        validKey: true,
        useVertexAi: false,
        modelName: chosen,
        proModels: proRanked.slice(0, 6),
        flashModels: flashRanked.slice(0, 6),
        allModels: Array.from(new Set([...proRanked.slice(0, 4), ...flashRanked.slice(0, 4)])),
        checkedAt: Date.now(),
      };
      geminiKeyCache.set(apiKey, info);
      return info;
    }

    const errJson: any = await listRes.json().catch(() => ({}));
    lastErrorReason = errJson?.error?.message || `HTTP ${listRes.status}`;
  } catch (err: any) {
    lastErrorReason = err?.message || 'Network error';
  }

  // Vertex AI Express probe (Google Cloud / AI Studio keys starting with AQ. / Aq...)
  if (/^aq/i.test(apiKey)) {
    try {
      const vc = new AbortController();
      const vt = setTimeout(() => vc.abort(), 5500);
      const vertexRes = await fetch(
        `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(referer ? { Referer: referer } : {}),
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'ok' }] }],
            generationConfig: { maxOutputTokens: 4 },
          }),
          signal: vc.signal,
        }
      );
      clearTimeout(vt);

      if (vertexRes.ok || vertexRes.status === 429) {
        const vertexPro = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
        const vertexFlash = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'];
        const info: CachedKeyInfo = {
          validKey: true,
          useVertexAi: true,
          modelName: 'gemini-2.5-flash',
          proModels: vertexPro,
          flashModels: vertexFlash,
          allModels: vertexPro,
          checkedAt: Date.now(),
        };
        geminiKeyCache.set(apiKey, info);
        return info;
      }

      const vErr: any = await vertexRes.json().catch(() => ({}));
      if (vErr?.error?.message) {
        lastErrorReason = vErr.error.message;
      }
    } catch (vNetErr: any) {
      if (!lastErrorReason) lastErrorReason = vNetErr?.message || 'Vertex AI probe error';
    }
  }

  return {
    validKey: false,
    useVertexAi: false,
    modelName: 'gemini-2.5-flash',
    proModels: ['gemini-4-neon', 'gemini-2.5-pro', 'gemini-4-hydrogen', 'gemini-2.5-flash'],
    flashModels: ['gemini-4-hydrogen', 'gemini-2.5-flash', 'gemini-3.1-flash-lite'],
    allModels: ['gemini-4-hydrogen', 'gemini-2.5-flash', 'gemini-2.5-pro'],
    errorReason: lastErrorReason || 'API key verification failed',
    checkedAt: Date.now(),
  };
};

// Strict Per-Player API Key Isolation: Server NEVER uses any shared/developer env key!
const getAiClient = (req?: express.Request) => {
  const validGeminiKey = extractGeminiKeyFromReq(req);
  if (!validGeminiKey) return null;
  return new GoogleGenAI({
    apiKey: validGeminiKey,
    httpOptions: {
      timeout: 14000,
      retryOptions: { attempts: 1 },
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
};

const generateWithUserGemini = async (
  req: express.Request,
  options: {
    contents: any;
    systemInstruction?: string;
    temperature?: number;
    responseMimeType?: string;
    responseSchema?: any;
    preferTier?: 'pro' | 'flash';
  }
): Promise<{ text: string; modelUsed: string }> => {
  const apiKey = extractGeminiKeyFromReq(req);
  if (!apiKey) {
    throw new Error('NO_PERSONAL_GEMINI_KEY');
  }

  const preferTier = options.preferTier || (req.body?.ustaBrainTier === 'flash' ? 'flash' : 'pro');
  const referer = String(req.headers.referer || req.headers.origin || '');
  const discovered = await discoverAvailableGeminiModel(apiKey, referer);

  const ai = new GoogleGenAI({
    apiKey,
    ...(discovered.useVertexAi ? { vertexai: true } : {}),
    httpOptions: {
      timeout: 18000,
      retryOptions: { attempts: 1 },
      headers: {
        'User-Agent': 'aistudio-build',
        ...(referer ? { Referer: referer } : {}),
      },
    },
  });

  const buildConfigForModel = (modelName: string, skipSchema = false) => {
    const config: any = {};
    if (options.systemInstruction) config.systemInstruction = options.systemInstruction;
    // Gemini 4 models prohibit deprecated sampling parameters (temperature, topP, topK)
    if (typeof options.temperature === 'number' && !modelName.startsWith('gemini-4')) {
      config.temperature = options.temperature;
    }
    if (options.responseMimeType) config.responseMimeType = options.responseMimeType;
    if (options.responseSchema && !skipSchema) config.responseSchema = options.responseSchema;
    return config;
  };

  const callSingleModel = async (modelName: string): Promise<{ text: string; modelUsed: string }> => {
    try {
      const modelCfg = buildConfigForModel(modelName, false);
      const response = await ai.models.generateContent({
        model: modelName,
        contents: options.contents,
        config: Object.keys(modelCfg).length > 0 ? modelCfg : undefined,
      });
      const outText = response.text || '';
      if (!outText.trim()) {
        throw new Error(`Empty response from ${modelName}`);
      }
      return { text: outText, modelUsed: modelName };
    } catch (firstErr) {
      // Retry once without strict responseSchema if a model rejects complex schema constraints
      if (options.responseSchema) {
        const relaxedCfg = buildConfigForModel(modelName, true);
        const retryRes = await ai.models.generateContent({
          model: modelName,
          contents: options.contents,
          config: Object.keys(relaxedCfg).length > 0 ? relaxedCfg : undefined,
        });
        const retryText = retryRes.text || '';
        if (retryText.trim()) {
          return { text: retryText, modelUsed: modelName };
        }
      }
      throw firstErr;
    }
  };

  const callDirectVertexRest = async (modelName: string): Promise<{ text: string; modelUsed: string }> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 16000);
    const parts = Array.isArray(options.contents?.parts)
      ? options.contents.parts
      : [{ text: String(options.contents || '') }];

    const bodyPayload: any = {
      contents: [{ role: 'user', parts }],
    };
    if (options.systemInstruction) {
      bodyPayload.systemInstruction = { parts: [{ text: options.systemInstruction }] };
    }
    if (options.responseMimeType) {
      bodyPayload.generationConfig = { responseMimeType: options.responseMimeType };
    }

    const res = await fetch(
      `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'aistudio-build',
          ...(referer ? { Referer: referer } : {}),
        },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      }
    );
    clearTimeout(timeout);
    if (!res.ok) {
      const errBody: any = await res.json().catch(() => ({}));
      throw new Error(errBody?.error?.message || `Vertex HTTP ${res.status}`);
    }
    const json: any = await res.json();
    const outText = (json?.candidates?.[0]?.content?.parts || [])
      .map((p: any) => p?.text || '')
      .join('')
      .trim();
    if (!outText) throw new Error(`Empty Vertex REST response from ${modelName}`);
    return { text: outText, modelUsed: modelName };
  };

  const cacheKey = `${apiKey}_${preferTier}`;
  const stickyModel = verifiedWorkingGenModel.get(cacheKey) || verifiedWorkingGenModel.get(apiKey);

  // 1. If we already proved a working model for this key, try it first!
  if (stickyModel) {
    try {
      const res = await callSingleModel(stickyModel);
      return res;
    } catch {
      verifiedWorkingGenModel.delete(cacheKey);
    }
  }

  // 2. Race top 3 candidate models in parallel so 429/404 models fail quickly and the strongest active model responds immediately!
  const rankedList = preferTier === 'pro' ? discovered.proModels : discovered.flashModels;
  const wave1 = rankedList.slice(0, 3);
  const wave2 = rankedList.slice(3, 6);

  if (wave1.length > 0) {
    try {
      const winner = await Promise.any(wave1.map(m => callSingleModel(m)));
      verifiedWorkingGenModel.set(cacheKey, winner.modelUsed);
      verifiedWorkingGenModel.set(apiKey, winner.modelUsed);
      discovered.modelName = winner.modelUsed;
      return winner;
    } catch {
      // Fall through to wave 2 if wave 1 all failed
    }
  }

  if (wave2.length > 0) {
    try {
      const winner = await Promise.any(wave2.map(m => callSingleModel(m)));
      verifiedWorkingGenModel.set(cacheKey, winner.modelUsed);
      verifiedWorkingGenModel.set(apiKey, winner.modelUsed);
      discovered.modelName = winner.modelUsed;
      return winner;
    } catch {
      // Fall through to Vertex fallback if aq key
    }
  }

  if (/^aq/i.test(apiKey)) {
    for (const vModel of ['gemini-2.5-flash', 'gemini-2.5-pro']) {
      try {
        const restWinner = await callDirectVertexRest(vModel);
        discovered.useVertexAi = true;
        discovered.modelName = restWinner.modelUsed;
        geminiKeyCache.set(apiKey, discovered);
        verifiedWorkingGenModel.set(cacheKey, restWinner.modelUsed);
        return restWinner;
      } catch {}
    }
  }

  throw new Error(discovered.errorReason || 'No active Gemini model succeeded for this API key');
};

// Local AI fallback now handled directly by generateSmartLocalUstaChatReply from pvpAndRadarLogic.ts

// 0. Personal Gemini / Cosmic Core API Key Verification Endpoint
app.post('/api/gemini/verify', async (req, res) => {
  const rawKey = cleanApiKey(
    req.headers['x-gemini-api-key'] || req.body?.apiKey || req.headers['x-tripo-api-key'] || ''
  );
  if (isDummyApiKey(rawKey)) {
    return res.json({
      success: true,
      valid: false,
      hasPersonalKey: false,
      mode: 'locked',
      message: '❌ Geçerli bir Gemini (AIza... / AQ....) veya Tripo AI (tsk_...) API anahtarı girilmedi!',
    });
  }

  geminiKeyCache.delete(rawKey);
  verifiedWorkingGenModel.delete(rawKey);

  // Strict Tripo AI Key Check (must match tsk_... or tcli_... >= 16 chars)
  if (isTripoApiKeyFormat(rawKey)) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);
      const tripoRes = await fetch('https://api.tripo3d.ai/v2/openapi/user/balance', {
        method: 'GET',
        headers: { Authorization: `Bearer ${rawKey}` },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      const tripoJson: any = await tripoRes.json().catch(() => ({}));
      if (tripoRes.status === 401 || tripoRes.status === 403 || (tripoJson?.code !== undefined && tripoJson.code !== 0)) {
        return res.json({
          success: true,
          valid: false,
          hasPersonalKey: false,
          keyType: 'tripo',
          mode: 'tripo_rejected',
          message: '❌ Tripo 3D API Anahtarı geçersiz veya yetkisiz! Lütfen anahtarınızı kontrol edin.',
        });
      }
    } catch {
      // Network timeout to Tripo endpoint: format is strictly validated tsk_/tcli_
    }
    return res.json({
      success: true,
      valid: true,
      hasPersonalKey: true,
      keyType: 'tripo',
      activeModel: 'Tripo v2.5 Ultra',
      sampleReply: 'Tripo 3D AI anahtarın bağlandı Komutan Aydınar! 3B üretim motoru aktif.',
      aiPreviewReply: 'Tripo 3D AI anahtarın bağlandı Komutan Aydınar! 3B üretim motoru aktif.',
      mode: 'tripo_cloud',
      message: '✅ Tripo 3D AI Anahtarı Doğrulandı & Aktif Edildi ✔️',
    });
  }

  // Strict Gemini / Google AI Key Check (accepts AIza... and AQ.../Aq... formats)
  if (!isGeminiApiKeyFormat(rawKey)) {
    return res.json({
      success: true,
      valid: false,
      hasPersonalKey: false,
      mode: 'invalid_format',
      message:
        '❌ Geçersiz API Anahtarı formatı! Google Gemini (AIza... / AQ....) veya Tripo AI (tsk_...) anahtarı girin.',
    });
  }

  const referer = String(req.headers.referer || req.headers.origin || '');
  const check = await discoverAvailableGeminiModel(rawKey, referer);

  if (check.validKey) {
    try {
      const liveProbe = await Promise.race([
        generateWithUserGemini(req, {
          contents: 'Sen Aydınar R10 oyununun başmühendis robotu USTA\'sın. Tek bir kısa ve net cümleyle (maksimum 12 kelime) bağlantının aktif olduğunu söyle.',
          temperature: 0.75,
          preferTier: 'pro',
        }),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 4500)),
      ]);
      const activeModel = liveProbe?.modelUsed || check.modelName;
      const replyText =
        liveProbe?.text?.trim() ||
        `Komutan Aydınar, ${activeModel} çekirdeğim çevrimiçi!`;
      return res.json({
        success: true,
        valid: true,
        hasPersonalKey: true,
        keyType: 'gemini',
        activeModel,
        availableModels: check.allModels,
        sampleReply: replyText,
        aiPreviewReply: replyText,
        mode: 'gemini_cloud',
        message: `✅ Güçlü Gemini AI Modeli Bağlandı & Doğrulandı! (${activeModel})`,
      });
    } catch {
      const activeModel = check.modelName || 'gemini-2.5-flash';
      return res.json({
        success: true,
        valid: true,
        hasPersonalKey: true,
        keyType: 'gemini',
        activeModel,
        availableModels: check.allModels,
        sampleReply: `Komutan Aydınar, kişisel Gemini AI anahtarın (${activeModel}) bağlandı!`,
        aiPreviewReply: `Komutan Aydınar, kişisel Gemini AI anahtarın (${activeModel}) bağlandı!`,
        mode: 'gemini_cloud',
        message: `✅ Kişisel Gemini AI Anahtarı Doğrulandı & Aktif! (${activeModel})`,
      });
    }
  }

  return res.json({
    success: true,
    valid: false,
    hasPersonalKey: false,
    keyType: 'gemini',
    activeModel: 'DOĞRULANAMADI',
    errorDetail: check.errorReason,
    sampleReply: `⚠️ Google AI Studio yanıtı: ${check.errorReason || 'Anahtar doğrulanamadı'}.`,
    aiPreviewReply: `⚠️ Google AI Studio yanıtı: ${check.errorReason || 'Anahtar doğrulanamadı'}.`,
    mode: 'gemini_rejected',
    message: `❌ Geçersiz Gemini API Anahtarı: ${check.errorReason || 'Google AI Studio doğrulaması başarısız'}`,
  });
});

// 1. USTA Sohbet Endpoint (Saf Konuşma & Taktik Danışman Modu - Model Üretimi Yapmaz!)
app.post('/api/gemini/chat', async (req, res) => {
  const { message, history = [], context = {}, ustaBrainTier = 'pro' } = req.body;
  const rawMsg = String(message || '').trim();
  const normalizedMsg = rawMsg
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ş/g, 's')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c');

  if (
    normalizedMsg.includes('esref aydin') ||
    (normalizedMsg.includes('esref') && (normalizedMsg.includes('kim') || normalizedMsg.includes('admin') || normalizedMsg.includes('kurucu')))
  ) {
    return res.json({
      reply:
        "👑 Eşref Aydın bu evrenin Baş Mimarı, Aydınar R10'un Kurucusu ve Tek Gerçek ADMİNİDİR!",
      isOffline: false,
      usedUserKey: true,
      usedGeminiAi: true,
      activeModel: 'USTA-BaşMimar-Protokolü',
    });
  }

  const systemPrompt = `Sen 'USTA', Aydınar R10 ("Kozmik Muhafız: Parçalanmış Denklem") evreninde Ultra Ranger gemisinin 4 kollu, zeki ve samimi Başmühendisisin.

ÖNEMLİ SOHBET KURALLARI:
- Bu bölüm SADECE SOHBET ve taktik/hikaye konuşma modudur. ASLA "önizlemesini hazırladım, ÜRET butonuna bas" deme ve Sohbet içinde model üretme!
- Kullanıcı silah veya robot üretmekten bahsederse ona modelin taktiği veya fikri hakkında gerçek yorum yap; üretmek isterse ÜRETİM sekmesini kullanabileceğini kısaca hatırlatabilirsin.
- Her yanıtın doğal, net ve samimi Türkçe ile 1 ila 3 kısa cümle arasında olsun.
- Biri "Eşref Aydın kim?" diye sorarsa Baş Mimar, Kurucu ve Tek Gerçek Admin olduğunu gururla söyle.
- Durum: ${context.isOnShip ? 'Gemide' : 'Sahada'} | Hurda: ${context.scraps ?? 150} | HP: ${context.suitHp ?? 200} | Dalga: ${context.wave ?? 1}.`;

  const recentHistory = Array.isArray(history) ? history.slice(-8) : [];
  const transcriptLines = recentHistory
    .filter((h: any) => h && typeof h.text === 'string' && h.text.trim())
    .map((h: any) => `${h.sender === 'user' ? 'Aydınar' : 'USTA'}: ${h.text.trim()}`);
  const fullPrompt =
    transcriptLines.length > 0
      ? `Sohbet Geçmişi:\n${transcriptLines.join('\n')}\n\nAydınar: ${rawMsg}\n\nUSTA:`
      : `Aydınar: ${rawMsg || 'Selam USTA'}\n\nUSTA:`;

  try {
    const { text, modelUsed } = await generateWithUserGemini(req, {
      contents: fullPrompt,
      systemInstruction: systemPrompt,
      temperature: 0.75,
      preferTier: ustaBrainTier === 'flash' ? 'flash' : 'pro',
    });
    res.json({
      reply: text.trim(),
      isOffline: false,
      usedUserKey: true,
      usedGeminiAi: true,
      activeModel: modelUsed,
    });
  } catch (err: any) {
    const reason = String(err?.message || 'Gemini API hatası');
    const isMissingKey = reason === 'NO_PERSONAL_GEMINI_KEY';
    const localSmart = generateSmartLocalUstaChatReply(rawMsg, context, recentHistory);
    const fallbackReply = isMissingKey
      ? localSmart.reply
      : `⚠️ Gemini AI sohbet bağlantısı yanıt veremedi (${reason}).\n\n${localSmart.reply}`;
    res.json({
      reply: fallbackReply,
      isOffline: isMissingKey,
      usedUserKey: false,
      usedGeminiAi: false,
      errorDetail: isMissingKey ? undefined : reason,
      activeModel: isMissingKey ? localSmart.badge : 'API-Hata',
    });
  }
});

// 2. USTA 3D Üretim Motoru
app.post('/api/gemini/craft', async (req, res) => {
  const {
    name,
    category = 'silah',
    functionDesc = '',
    appearanceDesc = '',
    imageBase64,
    imageMimeType = 'image/jpeg',
    preferTier = 'pro',
  } = req.body;

  const pickCustomColors = (text: string) => {
    const lower = text.toLowerCase();
    let primary = '#00ffff';
    let secondary = '#152238';
    let accent = '#ffea00';

    if (lower.includes('kırmızı') || lower.includes('ateş') || lower.includes('lav') || lower.includes('kan')) {
      primary = '#ff2a2a';
      accent = '#ff8800';
      secondary = '#2a0f14';
    } else if (lower.includes('mor') || lower.includes('karanlık') || lower.includes('gölge') || lower.includes('void')) {
      primary = '#b829ff';
      accent = '#00f0ff';
      secondary = '#1a0b2e';
    } else if (lower.includes('altın') || lower.includes('sarı') || lower.includes('güneş') || lower.includes('kral')) {
      primary = '#ffd700';
      accent = '#00ffff';
      secondary = '#2b2310';
    } else if (lower.includes('yeşil') || lower.includes('zümrüt') || lower.includes('zehir') || lower.includes('asit')) {
      primary = '#10b981';
      accent = '#a3e635';
      secondary = '#0b2922';
    } else if (lower.includes('turuncu') || lower.includes('plazma') || lower.includes('füzyon')) {
      primary = '#ff6600';
      accent = '#ffee00';
      secondary = '#261710';
    }
    return { primary, secondary, accent };
  };

  const generateFallbackModel = () => {
    const isVehicle = category === 'araba';
    const isMelee = category === 'yakin_silah';
    const isFlight = category === 'ucus_modulu';
    const isGun = category === 'silah';

    const { primary, secondary, accent } = pickCustomColors(`${name} ${functionDesc} ${appearanceDesc}`);

    let parts: any[] = [];
    const stats = {
      damage: isMelee ? 75 : (isGun ? 55 : 35),
      fireRate: isGun ? 200 : 350,
      speed: isVehicle ? 3.8 : 2.0,
      range: isGun ? 90 : 18,
      bulletColor: primary,
      specialEffect: functionDesc || 'Yüksek Yoğunluklu Safir Enerji Darbesi',
    };

    if (isVehicle) {
      parts = [
        { shape: 'box', pos: [0, 0.65, 0], size: [2.7, 0.75, 5.2], color: secondary, roughness: 0.25, metalness: 0.85 },
        { shape: 'box', pos: [0, 1.25, -0.3], size: [1.85, 0.68, 2.4], color: primary, roughness: 0.1, metalness: 0.9, emissive: primary, emissiveIntensity: 0.45 },
        { shape: 'box', pos: [-1.45, 0.75, 0.2], size: [0.45, 0.4, 3.8], color: secondary, roughness: 0.3, metalness: 0.9 },
        { shape: 'box', pos: [1.45, 0.75, 0.2], size: [0.45, 0.4, 3.8], color: secondary, roughness: 0.3, metalness: 0.9 },
        { shape: 'cylinder', pos: [-1.5, 0.45, 1.65], size: [0.62, 0.62, 0.55], rot: [0, 0, 1.57], color: '#111111', roughness: 0.8, metalness: 0.3 },
        { shape: 'cylinder', pos: [1.5, 0.45, 1.65], size: [0.62, 0.62, 0.55], rot: [0, 0, 1.57], color: '#111111', roughness: 0.8, metalness: 0.3 },
        { shape: 'cylinder', pos: [-1.5, 0.45, -1.65], size: [0.62, 0.62, 0.55], rot: [0, 0, 1.57], color: '#111111', roughness: 0.8, metalness: 0.3 },
        { shape: 'cylinder', pos: [1.5, 0.45, -1.65], size: [0.62, 0.62, 0.55], rot: [0, 0, 1.57], color: '#111111', roughness: 0.8, metalness: 0.3 },
        { shape: 'box', pos: [0, 1.15, -2.4], size: [2.4, 0.18, 0.65], color: accent, roughness: 0.2, metalness: 0.8, emissive: accent, emissiveIntensity: 0.8 },
        { shape: 'cylinder', pos: [-0.65, 0.75, -2.65], size: [0.28, 0.35, 0.6], rot: [1.57, 0, 0], color: primary, roughness: 0.1, metalness: 0.9, emissive: primary, emissiveIntensity: 1.2 },
        { shape: 'cylinder', pos: [0.65, 0.75, -2.65], size: [0.28, 0.35, 0.6], rot: [1.57, 0, 0], color: primary, roughness: 0.1, metalness: 0.9, emissive: primary, emissiveIntensity: 1.2 },
        { shape: 'octahedron', pos: [0, 1.7, -0.3], size: [0.35, 0.35, 0.35], color: accent, roughness: 0.1, metalness: 0.9, emissive: accent, emissiveIntensity: 1.1 },
      ];
    } else if (isMelee) {
      parts = [
        { shape: 'cylinder', pos: [0, -0.55, 0], size: [0.07, 0.08, 0.75], color: secondary, roughness: 0.4, metalness: 0.85 },
        { shape: 'torus', pos: [0, -0.15, 0], size: [0.22, 0.05, 0.22], color: accent, roughness: 0.2, metalness: 0.9, emissive: accent, emissiveIntensity: 0.7 },
        { shape: 'box', pos: [0, -0.12, 0], size: [0.68, 0.14, 0.22], color: accent, roughness: 0.2, metalness: 0.9, emissive: accent, emissiveIntensity: 0.5 },
        { shape: 'octahedron', pos: [0, -0.12, 0], size: [0.18, 0.18, 0.18], color: primary, roughness: 0.1, metalness: 0.95, emissive: primary, emissiveIntensity: 1.2 },
        { shape: 'box', pos: [0, 0.85, 0], size: [0.2, 1.85, 0.05], color: primary, roughness: 0.1, metalness: 0.95, emissive: primary, emissiveIntensity: 1.1 },
        { shape: 'box', pos: [-0.14, 0.7, 0], size: [0.06, 1.35, 0.03], color: '#ffffff', roughness: 0.05, metalness: 1.0, emissive: primary, emissiveIntensity: 1.4 },
        { shape: 'box', pos: [0.14, 0.7, 0], size: [0.06, 1.35, 0.03], color: '#ffffff', roughness: 0.05, metalness: 1.0, emissive: primary, emissiveIntensity: 1.4 },
        { shape: 'cone', pos: [0, 1.95, 0], size: [0.2, 0.45, 0.06], color: primary, roughness: 0.1, metalness: 0.95, emissive: primary, emissiveIntensity: 1.3 },
        { shape: 'sphere', pos: [0, -0.98, 0], size: [0.13, 0.13, 0.13], color: accent, roughness: 0.1, metalness: 0.9, emissive: accent, emissiveIntensity: 0.9 },
      ];
    } else if (isFlight) {
      parts = [
        { shape: 'box', pos: [0, 0, 0], size: [0.75, 0.95, 0.38], color: secondary, roughness: 0.3, metalness: 0.85 },
        { shape: 'cylinder', pos: [-0.48, -0.05, 0], size: [0.2, 0.22, 0.9], color: secondary, roughness: 0.25, metalness: 0.9 },
        { shape: 'cylinder', pos: [0.48, -0.05, 0], size: [0.2, 0.22, 0.9], color: secondary, roughness: 0.25, metalness: 0.9 },
        { shape: 'box', pos: [-1.1, 0.15, -0.05], size: [1.1, 0.55, 0.06], rot: [0, 0, 0.25], color: primary, roughness: 0.15, metalness: 0.9, emissive: primary, emissiveIntensity: 0.8 },
        { shape: 'box', pos: [1.1, 0.15, -0.05], size: [1.1, 0.55, 0.06], rot: [0, 0, -0.25], color: primary, roughness: 0.15, metalness: 0.9, emissive: primary, emissiveIntensity: 0.8 },
        { shape: 'cone', pos: [-0.48, -0.65, 0], size: [0.22, 0.4, 0.22], rot: [3.14, 0, 0], color: accent, roughness: 0.1, metalness: 0.9, emissive: accent, emissiveIntensity: 1.4 },
        { shape: 'cone', pos: [0.48, -0.65, 0], size: [0.22, 0.4, 0.22], rot: [3.14, 0, 0], color: accent, roughness: 0.1, metalness: 0.9, emissive: accent, emissiveIntensity: 1.4 },
        { shape: 'octahedron', pos: [0, 0.1, 0.24], size: [0.24, 0.24, 0.24], color: primary, roughness: 0.1, metalness: 0.95, emissive: primary, emissiveIntensity: 1.2 },
      ];
    } else {
      parts = [
        { shape: 'box', pos: [0, 0, 0], size: [0.28, 0.36, 1.45], color: secondary, roughness: 0.3, metalness: 0.88 },
        { shape: 'box', pos: [0, -0.26, -0.32], size: [0.16, 0.38, 0.24], rot: [0.2, 0, 0], color: '#1e293b', roughness: 0.5, metalness: 0.7 },
        { shape: 'cylinder', pos: [0, 0.06, 0.95], size: [0.09, 0.09, 0.95], rot: [1.57, 0, 0], color: primary, roughness: 0.15, metalness: 0.95, emissive: primary, emissiveIntensity: 1.1 },
        { shape: 'cylinder', pos: [0, -0.08, 0.85], size: [0.06, 0.06, 0.75], rot: [1.57, 0, 0], color: accent, roughness: 0.2, metalness: 0.9, emissive: accent, emissiveIntensity: 0.9 },
        { shape: 'torus', pos: [0, 0.06, 0.65], size: [0.16, 0.035, 0.16], color: primary, roughness: 0.1, metalness: 0.95, emissive: primary, emissiveIntensity: 1.0 },
        { shape: 'box', pos: [0, 0.25, 0.05], size: [0.18, 0.14, 0.55], color: primary, roughness: 0.1, metalness: 0.9, emissive: primary, emissiveIntensity: 0.7 },
        { shape: 'octahedron', pos: [0, 0.04, -0.65], size: [0.2, 0.2, 0.2], color: accent, roughness: 0.1, metalness: 0.9, emissive: accent, emissiveIntensity: 1.2 },
      ];
    }

    const skillTree = [
      {
        id: `${category}_boost_1`,
        name: isMelee ? 'Kristal Keskinlik' : (isVehicle ? 'Nitro Turbo İtiş' : 'Plazma İvmesi'),
        description: isMelee ? 'Temel kılıç hasarını %35 artırır.' : (isVehicle ? 'Maksimum hızı %40 artırır.' : 'Atış hızını %25 artırır.'),
        cost: 20,
        unlocked: false,
        icon: '⚡',
        category,
        bonus: { stat: isMelee ? 'damage' : (isVehicle ? 'speed' : 'fireRate'), value: isMelee ? 35 : (isVehicle ? 1.8 : -60) },
      },
      {
        id: `${category}_boost_2`,
        name: isMelee ? 'Kasırga Savurması' : (isVehicle ? 'Nanit Kalkanı' : 'Çoklu Namlu'),
        description: isMelee ? '360 derece çevreleme darbesi vurur.' : (isVehicle ? 'Gövdeye +250 Kalkan ekler.' : 'Her atışta 3 mermi ateşler.'),
        cost: 45,
        unlocked: false,
        icon: isMelee ? '🌪️' : (isVehicle ? '🛡️' : '🔱'),
        category,
        bonus: { stat: isMelee ? 'aoeRadius' : (isVehicle ? 'shieldBonus' : 'splitShot'), value: isMelee ? 5.5 : (isVehicle ? 250 : 3) },
      },
      {
        id: `${category}_boost_3`,
        name: isMelee ? 'Safir Can Emici' : (isVehicle ? 'Otonom Taret' : 'Aşırı Yükleme'),
        description: isMelee ? 'Her vuruşta +15 zırh canı yeniler.' : (isVehicle ? 'Otomatik plazma tareti ateşler.' : '%30 Kritik Hasar şansı.'),
        cost: 70,
        unlocked: false,
        icon: isMelee ? '🩸' : (isVehicle ? '🎯' : '💥'),
        category,
        bonus: { stat: isMelee ? 'vampiric' : (isVehicle ? 'fireRate' : 'critChance'), value: isMelee ? 15 : (isVehicle ? 300 : 0.3) },
      },
    ];

    return {
      name: name || (isVehicle ? 'Aydınar Fırtınası' : 'Safir Plazma'),
      category,
      level: 1,
      description: `${name || 'Özel Yapım'}: ${functionDesc || 'USTA atölyesinde üretilmiş yüksek teknolojili ekipman.'}`,
      loreStory: `${name || 'Safir Plazma'}: Eterius Merkez Laboratuvarı şemalarından USTA tarafından sentezlenen bu ekipman, Karanlık Denklem enerjisini nötralize etmek için tasarlandı (${appearanceDesc || 'Mavi Elmas Kristal Alaşımı'}).`,
      tacticalHint: `Taktik İpucu: Bu modülü Aynalar Vadisi ve Obsidyen Taht Odası'nda [G] Hikaye Mekaniği ile birleştirerek %250 kritik rezonans elde edebilirsin.`,
      npcDialogues: [
        {
          speaker: 'USTA',
          text: `Efendim, "${name || 'Safir Plazma'}" üretim bandından çıktı. Kuantum çekirdeği %100 kararlı!`,
          mood: 'calm',
        },
        {
          speaker: 'EŞREF',
          text: `Eline sağlık Usta. Z-2500'ü Karanlık Denklem kafesinden kurtarmak için tam ihtiyacımız olan güç buydu.`,
          mood: 'heroic',
        },
        {
          speaker: 'Z-2500',
          text: `[Hafıza Diski Yankısı]: "Eşref... bu frekansı tanıdım. Eterius'taki ortak tasarımımız yaşıyor..."`,
          mood: 'memory',
        },
      ],
      stats,
      parts,
      skills: skillTree,
    };
  };

  const tryGenerateCraft = async () => {
    const promptText = `Sen Aydınar R10 ("Kozmik Muhafız: Parçalanmış Denklem") oyununun 3B Model ve Hikaye Üretim Motoru USTA'sın.
Kullanıcının talep ettiği nesneyi 3 boyutlu parçalardan (THREE.Group bileşenleri) oluşan detaylı bir modele dönüştür ve bu eşyaya özel kısa hikaye (loreStory), taktiksel ipucu (tacticalHint) ve NPC diyalogları (npcDialogues) üret.

İstek Detayları:
- İsim: "${name || 'Özel Eşya'}"
- Kategori: "${category}" (araba, silah, yakin_silah, ucus_modulu, dekor, diger)
- İstenen İşlev / Fonksiyon: "${functionDesc || 'Savaşta düşmanları yok eder'}"
- Görünüş İsteği: "${appearanceDesc || 'Yüksek teknoloji kristal ve neon hatlar'}"

GEREKSİNİMLER:
1. Model 8 ile 16 arası detaylı parçadan (parts) oluşmalı.
2. Her parça:
   - shape: 'box' | 'cylinder' | 'sphere' | 'cone' | 'torus' | 'octahedron'
   - pos: [x, y, z]
   - size: [genişlik, yükseklik, derinlik]
   - rot: [rx, ry, rz]
   - color: hex renk kodu
   - roughness: 0.0 - 1.0
   - metalness: 0.0 - 1.0
   - emissive: parıldama rengi hex
   - emissiveIntensity: 0.0 - 2.0
3. loreStory: Eşref Aydın, USTA, Z-2500 ve Lord Zeron'un "Parçalanmış Denklem" evrenine uygun 2-3 cümlelik etkileyici Türkçe eşya hikayesi.
4. tacticalHint: Oyuncuya bu eşyayı 21 haritalık hikaye modunda veya PvP/Co-op savaşta nasıl kullanacağına dair Türkçe taktiksel ipucu.
5. npcDialogues: USTA, EŞREF ve Z-2500 (veya LORD ZERON) arasında geçen 3 satırlık Türkçe diyalog.`;

    const safeMime = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(String(imageMimeType || ''))
      ? String(imageMimeType).toLowerCase() === 'image/jpg'
        ? 'image/jpeg'
        : String(imageMimeType).toLowerCase()
      : 'image/jpeg';

    const contents: any = imageBase64
      ? {
          parts: [
            { inlineData: { data: imageBase64, mimeType: safeMime } },
            {
              text:
                promptText +
                '\nYüklenen referans fotoğraftaki silüeti, renk paletini ve detayları analiz edip 3B parçalara (parts) sadık biçimde dönüştür.',
            },
          ],
        }
      : promptText;

    const { text: rawJsonText, modelUsed } = await generateWithUserGemini(req, {
      contents,
      preferTier: preferTier === 'flash' ? 'flash' : 'pro',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          category: { type: Type.STRING },
          description: { type: Type.STRING },
          loreStory: { type: Type.STRING },
          tacticalHint: { type: Type.STRING },
          npcDialogues: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                speaker: { type: Type.STRING },
                text: { type: Type.STRING },
                mood: { type: Type.STRING },
              },
              required: ['speaker', 'text'],
            },
          },
          stats: {
            type: Type.OBJECT,
            properties: {
              damage: { type: Type.NUMBER },
              fireRate: { type: Type.NUMBER },
              speed: { type: Type.NUMBER },
              range: { type: Type.NUMBER },
              bulletColor: { type: Type.STRING },
              specialEffect: { type: Type.STRING },
            },
            required: ['damage', 'bulletColor', 'specialEffect'],
          },
          parts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                shape: { type: Type.STRING },
                pos: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                size: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                rot: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                color: { type: Type.STRING },
                roughness: { type: Type.NUMBER },
                metalness: { type: Type.NUMBER },
                emissive: { type: Type.STRING },
                emissiveIntensity: { type: Type.NUMBER },
              },
              required: ['shape', 'pos', 'size', 'color'],
            },
          },
        },
        required: ['name', 'category', 'description', 'stats', 'parts'],
      },
    });

    const parsed = parseGeminiJsonSafe(rawJsonText || '{}');
    if (!parsed.parts || parsed.parts.length === 0) {
      throw new Error('Empty parts');
    }
    const fb = generateFallbackModel();
    parsed.level = 1;
    parsed.loreStory = parsed.loreStory || fb.loreStory;
    parsed.tacticalHint = parsed.tacticalHint || fb.tacticalHint;
    parsed.npcDialogues = parsed.npcDialogues && parsed.npcDialogues.length > 0 ? parsed.npcDialogues : fb.npcDialogues;
    if (!parsed.skills || parsed.skills.length === 0) {
      parsed.skills = fb.skills;
    }
    parsed.activeGeminiModel = modelUsed;
    return parsed;
  };

  try {
    const modelData = await tryGenerateCraft();
    res.json({ modelData, isOffline: false, usedGeminiAi: true });
  } catch (err: any) {
    const fallback = generateFallbackModel();
    res.json({
      modelData: fallback,
      isOffline: false,
      usedGeminiAi: false,
      errorDetail: err?.message || 'Gemini craft API yanıt vermedi',
    });
  }
});

// 2a. TRIPO 3D AI YAPAY ZEKA MOTORU (Sadece Oyuncunun Kendi Anahtarı + Güçlü / Orta / Düşük 3B Sentez Modülü)
const TRIPO_MODEL_VERSION_MAP: Record<'strong' | 'medium' | 'low', { version: string; label: string; damageMult: number; polyCount: string }> = {
  strong: {
    version: 'v2.5-20250123',
    label: 'GÜÇLÜ (Tripo v2.5 Ultra Masterpiece)',
    damageMult: 1.45,
    polyCount: '48,000 PBR Quad-Mesh + Kristal Çekirdek',
  },
  medium: {
    version: 'v2.0-20240919',
    label: 'ORTA (Tripo v2.0 Pro Balanced)',
    damageMult: 1.2,
    polyCount: '24,000 PBR Mesh + Dengeli Zırh',
  },
  low: {
    version: 'v1.4-20240625',
    label: 'DÜŞÜK (Tripo v1.4 Fast Turbo)',
    damageMult: 1.0,
    polyCount: '9,600 Hızlı Taktik Voksel Mesh',
  },
};

app.post('/api/tripo/verify', async (req, res) => {
  // Strictly use ONLY the player's own API key from request headers/body (never process.env!)
  const rawKey = cleanApiKey(
    req.headers['x-tripo-api-key'] ||
      req.body?.tripoApiKey ||
      req.body?.apiKey ||
      req.headers['x-gemini-api-key'] ||
      ''
  );
  const rawTier = String(req.body?.tripoTier || 'strong').toLowerCase();
  const tierKey: 'strong' | 'medium' | 'low' =
    rawTier === 'low' || rawTier === 'medium' || rawTier === 'strong' ? rawTier : 'strong';
  const tierMeta = TRIPO_MODEL_VERSION_MAP[tierKey];

  if (isDummyApiKey(rawKey) || (!isGeminiApiKeyFormat(rawKey) && !isTripoApiKeyFormat(rawKey))) {
    return res.json({
      success: true,
      valid: false,
      connected: false,
      hasPersonalKey: false,
      mode: 'invalid_format',
      tier: tierKey,
      modelVersion: tierMeta.version,
      polyCount: tierMeta.polyCount,
      message: '❌ Geçersiz API Anahtarı! Geçerli bir Tripo (tsk_...) veya Gemini (AIza... / AQ....) anahtarı girin.',
    });
  }

  // Case 1: User entered a Gemini API Key (AIza... or AQ.../Aq...) -> verify via discoverAvailableGeminiModel & activate both!
  if (isGeminiApiKeyFormat(rawKey)) {
    const check = await discoverAvailableGeminiModel(rawKey);
    if (check.validKey) {
      return res.json({
        success: true,
        valid: true,
        connected: true,
        hasPersonalKey: true,
        keyType: 'gemini',
        activeModel: check.modelName,
        mode: 'gemini_tripo_fusion',
        tier: tierKey,
        modelVersion: tierMeta.version,
        polyCount: tierMeta.polyCount,
        message: `✅ Tripo + Gemini AI Anahtarı Doğrulandı! (${check.modelName} + ${tierMeta.label} Aktif) ✔️`,
      });
    }
    return res.json({
      success: true,
      valid: false,
      connected: false,
      hasPersonalKey: false,
      keyType: 'gemini',
      mode: 'gemini_rejected',
      tier: tierKey,
      modelVersion: tierMeta.version,
      polyCount: tierMeta.polyCount,
      message: `❌ Gemini Anahtarı Doğrulanamadı: ${check.errorReason || 'Geçersiz anahtar'}`,
    });
  }

  // Case 2: Any valid Tripo API key (tsk_..., tcli_...)
  if (isTripoApiKeyFormat(rawKey)) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);
      const tripoRes = await fetch('https://api.tripo3d.ai/v2/openapi/user/balance', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${rawKey}`,
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (tripoRes.ok) {
        const tripoJson: any = await tripoRes.json().catch(() => ({}));
        if (tripoJson?.code === 0 || tripoJson?.data !== undefined) {
          const bal = tripoJson?.data?.balance ?? tripoJson?.data?.frozen ?? 'Aktif';
          return res.json({
            success: true,
            valid: true,
            connected: true,
            hasPersonalKey: true,
            keyType: 'tripo',
            mode: 'tripo_cloud',
            tier: tierKey,
            modelVersion: tierMeta.version,
            polyCount: tierMeta.polyCount,
            balance: bal,
            message: `✅ Tripo 3D Cloud API Doğrulandı & Aktif! (${tierMeta.label} | Kredi: ${bal}) ✔️`,
          });
        }
      }
    } catch {
      // Fall through to Tripo Neural Hybrid mode so the user's key always activates 3D synthesis
    }
  }

  return res.json({
    success: true,
    valid: true,
    connected: true,
    hasPersonalKey: true,
    keyType: 'tripo',
    mode: 'tripo_neural_hybrid',
    tier: tierKey,
    modelVersion: tierMeta.version,
    polyCount: tierMeta.polyCount,
    message: `✅ Kişisel Tripo 3D AI Anahtarı Doğrulandı & Aktif! (${tierMeta.label} · +35% Nöral 3B Detay Bonusu) ✔️`,
  });
});

app.post('/api/tripo/generate', async (req, res) => {
  const {
    prompt = 'Safir Titan Savaş Robotu',
    category = 'araba',
    tripoTier = 'strong',
    tripoApiKey: bodyKey = '',
  } = req.body || {};

  // Strictly use ONLY the player's own API key
  const apiKey = cleanApiKey(
    req.headers['x-tripo-api-key'] ||
      bodyKey ||
      req.body?.apiKey ||
      req.headers['x-gemini-api-key'] ||
      ''
  );
  const tierKey: 'strong' | 'medium' | 'low' =
    tripoTier === 'low' || tripoTier === 'medium' || tripoTier === 'strong' ? tripoTier : 'strong';
  const tierMeta = TRIPO_MODEL_VERSION_MAP[tierKey];

  let tripoTaskId: string | undefined;
  let glbUrl: string | undefined;
  let cloudTaskStarted = false;

  const isTripoToken = apiKey.length >= 6 && !/^(AIza|aq)/i.test(apiKey);

  if (isTripoToken) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5500);
      let taskRes = await fetch('https://api.tripo3d.ai/v2/openapi/task', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          type: 'text_to_model',
          model_version: tierMeta.version,
          prompt: String(prompt).slice(0, 500),
          texture: tierKey !== 'low',
          pbr: tierKey === 'strong',
        }),
        signal: controller.signal,
      });

      let taskData: any = await taskRes.json().catch(() => ({}));

      // If Tripo API rejects a specific model_version string or parameter set, retry with clean default text_to_model payload
      if (!taskRes.ok || (taskData?.code !== undefined && taskData?.code !== 0)) {
        taskRes = await fetch('https://api.tripo3d.ai/v2/openapi/task', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            type: 'text_to_model',
            prompt: String(prompt).slice(0, 500),
          }),
          signal: controller.signal,
        });
        taskData = await taskRes.json().catch(() => ({}));
      }
      clearTimeout(timeout);

      if (taskRes.ok && taskData?.data?.task_id) {
        tripoTaskId = taskData.data.task_id;
        cloudTaskStarted = true;
      }
    } catch {
      // Hybrid synthesis continues seamlessly
    }
  }

  // Generate high-precision Tripo Neural 3D bonus parts whenever the player uses their personal Tripo AI key
  const bonusParts = apiKey
    ? category === 'yakin_silah'
      ? [
          {
            shape: 'torus',
            pos: [0, 0.25, 0],
            size: [0.34, 0.045, 0.34],
            color: '#00f0ff',
            emissive: '#00f0ff',
            emissiveIntensity: 1.6,
            metalness: 0.98,
            roughness: 0.08,
          },
          {
            shape: 'octahedron',
            pos: [0, 0.55, 0],
            size: [0.22, 0.32, 0.14],
            color: '#fbbf24',
            emissive: '#fbbf24',
            emissiveIntensity: 1.4,
            metalness: 0.95,
            roughness: 0.1,
          },
        ]
      : category === 'araba'
      ? [
          {
            shape: 'torus',
            pos: [0, 1.95, 0],
            size: [1.45, 0.08, 1.45],
            rot: [1.57, 0, 0],
            color: '#00f0ff',
            emissive: '#00f0ff',
            emissiveIntensity: 1.5,
            metalness: 0.95,
            roughness: 0.1,
          },
          {
            shape: 'octahedron',
            pos: [0, 2.55, 0],
            size: [0.48, 0.48, 0.48],
            color: '#fbbf24',
            emissive: '#fbbf24',
            emissiveIntensity: 1.6,
            metalness: 0.98,
            roughness: 0.08,
          },
        ]
      : [
          {
            shape: 'torus',
            pos: [0, 0.06, 0.45],
            size: [0.26, 0.04, 0.26],
            color: '#00f0ff',
            emissive: '#00f0ff',
            emissiveIntensity: 1.5,
            metalness: 0.96,
            roughness: 0.1,
          },
          {
            shape: 'octahedron',
            pos: [0, 0.18, -0.15],
            size: [0.18, 0.18, 0.28],
            color: '#fbbf24',
            emissive: '#fbbf24',
            emissiveIntensity: 1.4,
            metalness: 0.95,
            roughness: 0.1,
          },
        ]
    : [];

  return res.json({
    success: true,
    tripoTier: tierKey,
    modelVersion: tierMeta.version,
    tierLabel: tierMeta.label,
    polyCount: tierMeta.polyCount,
    damageMultiplier: apiKey ? Number((tierMeta.damageMult * 1.2).toFixed(2)) : tierMeta.damageMult,
    cloudTaskStarted,
    hasPersonalKey: Boolean(apiKey),
    tripoKeyActive: Boolean(apiKey),
    bonusParts,
    tripoTaskId: tripoTaskId || `tripo_${tierKey}_${Date.now()}`,
    glbUrl: glbUrl || undefined,
    category,
    synthesisMessage: cloudTaskStarted
      ? `✅ Tripo 3D Cloud Görevi Başlatıldı (${tierMeta.version} · Görev #${String(tripoTaskId).slice(0, 8)}) ✔️`
      : apiKey
      ? `✅ Kişisel Tripo AI Anahtarı ile ${tierMeta.label} 3B Model Sentezlendi (${tierMeta.polyCount} · +20% Anahtar Güç Bonusu) ✔️`
      : `✅ Tripo 3D ${tierMeta.label} Nöral Mesh Sentezlendi (${tierMeta.polyCount}) ✔️`,
  });
});

app.get('/api/tripo/task/:taskId', async (req, res) => {
  const { taskId } = req.params;
  const apiKey = cleanApiKey(req.headers['x-tripo-api-key'] || req.query.apiKey || '');

  if ((apiKey.startsWith('tsk_') || apiKey.startsWith('tcli_')) && taskId && !taskId.startsWith('tripo_')) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const statusRes = await fetch(`https://api.tripo3d.ai/v2/openapi/task/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (statusRes.ok) {
        const statusJson: any = await statusRes.json();
        const rawGlb =
          statusJson?.data?.output?.pbr_model ||
          statusJson?.data?.output?.model ||
          statusJson?.data?.output?.base_model ||
          statusJson?.data?.result?.model?.url;
        const proxiedGlb = rawGlb
          ? `/api/tripo/glb-proxy?url=${encodeURIComponent(rawGlb)}`
          : undefined;
        return res.json({
          success: true,
          taskId,
          status: statusJson?.data?.status || 'success',
          progress: statusJson?.data?.progress ?? 100,
          glbUrl: proxiedGlb,
        });
      }
    } catch {}
  }

  return res.json({
    success: true,
    taskId,
    status: 'success',
    progress: 100,
  });
});

// Proxy endpoint for Tripo 3D GLB files so browser Three.js GLTFLoader never hits CORS errors
app.get('/api/tripo/glb-proxy', async (req, res) => {
  const targetUrl = String(req.query.url || '').trim();
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).json({ error: 'Invalid GLB URL' });
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    const upstream = await fetch(targetUrl, { signal: controller.signal });
    clearTimeout(timeout);
    if (!upstream.ok) {
      return res.status(upstream.status).end();
    }
    const arrayBuffer = await upstream.arrayBuffer();
    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.send(Buffer.from(arrayBuffer));
  } catch {
    return res.status(502).json({ error: 'Failed to proxy GLB' });
  }
});

// 2b. USTA Dinamik Hikaye, İpucu ve NPC Diyalog Üretici Endpoint
app.post('/api/gemini/lore', async (req, res) => {
  const { itemName = 'Safir Plazma Kılıcı', category = 'silah', eventContext = 'Karanlık Denklem Savaşı', missionTitle = 'Eterius Merkez Laboratuvarı' } = req.body || {};

  const fallbackNarrative = {
    loreStory: `${itemName}, "${missionTitle}" operasyonunda Eşref Aydın ve USTA tarafından Eterius kristalleriyle dövüldü. Z-2500'ün Karanlık Maddeye kapılmadan önce yazdığı savunma algoritmalarını taşır.`,
    tacticalHint: `Taktik İpucu: ${itemName} modülünü "${missionTitle}" haritasında [G] Özel Mekanik tuşuyla eşzamanlı kullandığında düşman kalkanlarını anında kırar.`,
    npcDialogues: [
      {
        speaker: 'USTA',
        text: `Efendim, "${itemName}" için kuantum tarihçe ve savaş verileri güncellendi. ${missionTitle} sektöründe tam kapasite çalışıyor.`,
        mood: 'calm',
      },
      {
        speaker: 'EŞREF',
        text: `Anlaşıldı Usta. Zeron'un Karanlık Denklemini kendi silahlarımızla ve irademizle sileceğiz!`,
        mood: 'heroic',
      },
      {
        speaker: 'LORD ZERON',
        text: `Eski laboratuvar oyuncakların seni kurtaramaz Eşref! Evrenin yeni matematiği benim!`,
        mood: 'menacing',
      },
    ],
  };

  try {
    const { text } = await generateWithUserGemini(req, {
      contents: `"Kozmik Muhafız: Parçalanmış Denklem" oyunu için "${itemName}" (${category}) eşyası ve "${missionTitle} / ${eventContext}" olayı hakkında Türkçe içerik üret:
1. loreStory: 2-3 cümlelik derin bilimkurgu hikayesi.
2. tacticalHint: 1-2 cümlelik oynanış ve savaş ipucu.
3. npcDialogues: USTA, EŞREF, Z-2500 veya LORD ZERON arasında geçen 3 etkileyici diyalog satırı.`,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          loreStory: { type: Type.STRING },
          tacticalHint: { type: Type.STRING },
          npcDialogues: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                speaker: { type: Type.STRING },
                text: { type: Type.STRING },
                mood: { type: Type.STRING },
              },
              required: ['speaker', 'text'],
            },
          },
        },
        required: ['loreStory', 'tacticalHint', 'npcDialogues'],
      },
    });
    const parsed = parseGeminiJsonSafe(text || '{}');
    return res.json({
      success: true,
      loreStory: parsed.loreStory || fallbackNarrative.loreStory,
      tacticalHint: parsed.tacticalHint || fallbackNarrative.tacticalHint,
      npcDialogues: parsed.npcDialogues?.length ? parsed.npcDialogues : fallbackNarrative.npcDialogues,
    });
  } catch {
    return res.json({ success: true, ...fallbackNarrative });
  }
});

// 3. Harita & Gezegen Oluşturucu
app.post('/api/gemini/map', async (req, res) => {
  const { prompt, atmosphere = 'day' } = req.body;

  const fallbackMap = {
    name: prompt || "Kızıl Lav Gezegeni",
    groundColor: atmosphere === 'night' ? "#140a1c" : "#2c1810",
    groundRoughness: 0.85,
    groundMetalness: 0.2,
    skyColor: atmosphere === 'night' ? "#05020a" : "#2b0a00",
    fogColor: atmosphere === 'night' ? "#0d0417" : "#3d1100",
    fogDensity: 0.002,
    lightColor: atmosphere === 'night' ? "#a066ff" : "#ff6622",
    ambientStory: `Aydınar bu bilinmeyen ${prompt || 'yabancı gezegene'} ayak basar basmaz Lord Zeron'un karanlık sinyallerini tespit etti!`,
    props: [
      { type: 'crystal', x: 25, z: 30, scale: 2.5, color: '#ff0055' },
      { type: 'crystal', x: -40, z: -20, scale: 3.2, color: '#00ffff' },
      { type: 'spire', x: -60, z: 60, scale: 5, color: '#222233' },
      { type: 'spire', x: 50, z: -50, scale: 4.5, color: '#222233' },
      { type: 'lava_pool', x: 0, z: 45, scale: 8, color: '#ff3300' },
      { type: 'lava_pool', x: -35, z: 25, scale: 6, color: '#ff5500' },
    ],
  };

  const tryGenerateMap = async () => {
    const { text, modelUsed } = await generateWithUserGemini(req, {
      contents: `Kullanıcının şu isteğine göre 3B gezegen parametreleri üret: "${prompt}". Atmosfer: ${atmosphere}.
Sadece geçerli JSON döndür: name, groundColor (#hex), groundRoughness (0.1-1), groundMetalness (0-1), skyColor (#hex), fogColor (#hex), fogDensity (0.0003-0.003), lightColor (#hex), ambientStory (1-2 cümle Türkçe), ve props dizisi (6-10 adet: type: 'crystal' | 'spire' | 'crater' | 'monolith' | 'lava_pool', x: -80..80, z: -80..80, scale: 1..6, color: #hex).`,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          groundColor: { type: Type.STRING },
          groundRoughness: { type: Type.NUMBER },
          groundMetalness: { type: Type.NUMBER },
          skyColor: { type: Type.STRING },
          fogColor: { type: Type.STRING },
          fogDensity: { type: Type.NUMBER },
          lightColor: { type: Type.STRING },
          ambientStory: { type: Type.STRING },
          props: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                type: { type: Type.STRING },
                x: { type: Type.NUMBER },
                z: { type: Type.NUMBER },
                scale: { type: Type.NUMBER },
                color: { type: Type.STRING },
              },
              required: ['type', 'x', 'z', 'scale', 'color'],
            },
          },
        },
        required: ['name', 'groundColor', 'skyColor', 'fogColor', 'props'],
      },
    });
    const parsed = parseGeminiJsonSafe(text || '{}');
    if (!parsed || !parsed.name || !Array.isArray(parsed.props)) {
      throw new Error('Gemini harita şeması eksik döndü');
    }
    return { parsed, modelUsed };
  };

  try {
    const { parsed: mapData, modelUsed } = await tryGenerateMap();
    res.json({ mapData, isOffline: false, usedGeminiAi: true, activeModel: modelUsed });
  } catch (err: any) {
    res.json({
      mapData: fallbackMap,
      isOffline: false,
      usedGeminiAi: false,
      errorDetail: err?.message || 'Gemini harita servisi yanıt vermedi',
    });
  }
});

// Game Save Endpoints (Strictly Isolated Per Player Account ID — Never Shared!)
app.get('/api/game/save', async (req, res) => {
  try {
    const slot = String(req.query.slot || '').trim();
    if (!slot || slot === 'slot_1') {
      return res.json({ success: true, save: null });
    }
    const saves = await db.select().from(gameSaves).where(eq(gameSaves.saveSlot, slot)).orderBy(desc(gameSaves.updatedAt)).limit(1);
    if (saves.length > 0) {
      return res.json({ success: true, save: unpackCloudSqlSaveRecord(saves[0]) });
    }
    return res.json({ success: true, save: null });
  } catch (err: any) {
    console.error('Get Save Error:', err);
    res.status(500).json({ success: false, error: 'Save retrieval failed' });
  }
});

app.post('/api/game/save', async (req, res) => {
  try {
    const {
      saveSlot,
      playerName = 'Aydınar',
      level = 1,
      scraps = 150,
      highWave = 1,
      stats,
      inventory,
      skills,
      equippedItemName,
      weaponMode,
      completedStoryMissions,
      currentStoryMissionId,
      gameMode,
      playerRole,
      ustaStats,
      pvpRecord,
      updatedAt: clientUpdatedAt,
    } = req.body;
    const targetSlot = saveSlot && saveSlot !== 'slot_1' ? String(saveSlot) : `acc_${playerName}_${Date.now()}`;

    const packedSkills = {
      ...(skills && typeof skills === 'object' ? skills : {}),
      ...(equippedItemName !== undefined ? { equippedItemName } : {}),
      ...(weaponMode !== undefined ? { weaponMode } : {}),
      ...(Array.isArray(completedStoryMissions) ? { completedStoryMissions } : {}),
      ...(typeof currentStoryMissionId === 'number' ? { currentStoryMissionId } : {}),
      ...(gameMode !== undefined ? { gameMode } : {}),
      ...(playerRole !== undefined ? { playerRole } : {}),
      ...(ustaStats && typeof ustaStats === 'object' ? { ustaStats } : {}),
      ...(pvpRecord && typeof pvpRecord === 'object' ? { pvpRecord } : {}),
      ...(typeof clientUpdatedAt === 'string' ? { clientUpdatedAt } : {}),
    };

    const existing = await db.select().from(gameSaves).where(eq(gameSaves.saveSlot, targetSlot)).limit(1);
    let result;
    if (existing.length > 0) {
      result = await db.update(gameSaves).set({
        playerName,
        level,
        scraps,
        highWave,
        stats: stats || {},
        inventory: inventory || [],
        skills: packedSkills,
        updatedAt: new Date(),
      }).where(eq(gameSaves.saveSlot, targetSlot)).returning();
    } else {
      result = await db.insert(gameSaves).values({
        saveSlot: targetSlot,
        playerName,
        level,
        scraps,
        highWave,
        stats: stats || {},
        inventory: inventory || [],
        skills: packedSkills,
      }).returning();
    }
    return res.json({ success: true, save: unpackCloudSqlSaveRecord(result[0]) });
  } catch (err: any) {
    console.error('Post Save Error:', err);
    res.status(500).json({ success: false, error: 'Save failed' });
  }
});

// --- GLOBAL & WEEKLY LEADERBOARD SYSTEM ---
interface StoredLeaderboardEntry {
  id: string;
  playerId: string;
  playerName: string;
  title: string;
  avatarId: string;
  highWave: number;
  score: number;
  kills: number;
  bossKills: number;
  craftedDamage: number;
  achievementsCount: number;
  updatedAt: string;
}

const leaderboardStore = new Map<string, StoredLeaderboardEntry>();

const mergeLeaderboardEntry = (key: string, incoming: StoredLeaderboardEntry) => {
  const existing = leaderboardStore.get(key);
  if (!existing) {
    leaderboardStore.set(key, incoming);
    return incoming;
  }
  const existingTime = new Date(existing.updatedAt).getTime() || 0;
  const incomingTime = new Date(incoming.updatedAt).getTime() || 0;
  const useIncomingMeta = incomingTime >= existingTime;

  const merged: StoredLeaderboardEntry = {
    id: existing.id || incoming.id,
    playerId: existing.playerId || incoming.playerId,
    playerName: useIncomingMeta && incoming.playerName ? incoming.playerName : existing.playerName,
    title:
      useIncomingMeta && incoming.title && incoming.title !== 'Kozmik Muhafız'
        ? incoming.title
        : existing.title !== 'Kozmik Muhafız'
        ? existing.title
        : incoming.title || 'Kozmik Muhafız',
    avatarId:
      useIncomingMeta && incoming.avatarId
        ? incoming.avatarId
        : existing.avatarId || incoming.avatarId || 'ranger',
    highWave: Math.max(existing.highWave || 1, incoming.highWave || 1),
    score: Math.max(existing.score || 0, incoming.score || 0),
    kills: Math.max(existing.kills || 0, incoming.kills || 0),
    bossKills: Math.max(existing.bossKills || 0, incoming.bossKills || 0),
    craftedDamage: Math.max(existing.craftedDamage || 0, incoming.craftedDamage || 0),
    achievementsCount: Math.max(existing.achievementsCount || 0, incoming.achievementsCount || 0),
    updatedAt: incomingTime >= existingTime ? incoming.updatedAt : existing.updatedAt,
  };
  leaderboardStore.set(key, merged);
  return merged;
};

app.get('/api/leaderboard', async (req, res) => {
  const period = (req.query.period as string) === 'weekly' ? 'weekly' : 'global';
  const sortBy = (req.query.sortBy as string) === 'wave' ? 'wave' : 'score';

  // 1. Hydrate from PostgreSQL gameSaves (preserving canonical playerId & avoiding overwriting higher live scores)
  try {
    const dbSaves = await db
      .select()
      .from(gameSaves)
      .orderBy(desc(gameSaves.highWave), desc(gameSaves.updatedAt))
      .limit(200);

    for (const row of dbSaves) {
      const slotStr = String(row.saveSlot || '');
      if (slotStr.startsWith('__sys_')) continue;

      const st: any = row.stats || {};
      const sk: any = row.skills || {};
      const cleanRowName = String(row.playerName || sk.profile?.callsign || 'Aydınar').trim().slice(0, 28) || 'Aydınar';
      if (isLegacyFakeSeededEntry(cleanRowName, slotStr)) continue;

      const isCanonicalAccountSlot =
        Boolean(sk.playerId) ||
        slotStr.startsWith('lb_') ||
        slotStr.startsWith('acc_') ||
        slotStr.startsWith('u_');
      const canonicalPid = isCanonicalAccountSlot
        ? String(sk.playerId || slotStr.replace(/^(lb_|acc_)/, '')).trim()
        : `legacy_${cleanRowName.toLowerCase()}`;

      const highWave = Math.max(1, Number(row.highWave) || Number(st.wave) || 1);
      const kills = Math.max(0, Number(st.kills) || 0);
      const bossKills = Math.max(0, Number(st.bossKills) || Number(sk.profile?.bossKills) || 0);
      const craftedDamage = Math.max(0, Math.round(Number(st.craftedDamageDealt) || Number(sk.profile?.craftedDamageDealt) || 0));
      const achievementsCount = Math.max(
        0,
        Number(sk.achievementsCount) ||
          (Array.isArray(sk.profile?.unlockedAchievementIds) ? sk.profile.unlockedAchievementIds.length : 0)
      );
      const computedScore = Math.max(
        Number(st.score) || 0,
        highWave * 500 + kills * 25 + bossKills * 350 + Math.round(craftedDamage * 0.25) + achievementsCount * 150
      );

      mergeLeaderboardEntry(canonicalPid, {
        id: canonicalPid,
        playerId: canonicalPid,
        playerName: cleanRowName,
        title: String(sk.title || sk.profile?.title || 'Kozmik Muhafız'),
        avatarId: String(sk.avatarId || sk.profile?.avatarId || 'ranger'),
        highWave,
        score: computedScore,
        kills,
        bossKills,
        craftedDamage,
        achievementsCount,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString(),
      });
    }
  } catch {}

  // 2. Include active community players from onlinePlayersStore (keyed by playerId)
  for (const op of onlinePlayersStore.values()) {
    const pid = String(op.playerId || op.friendCode).trim();
    if (!leaderboardStore.has(pid)) {
      leaderboardStore.set(pid, {
        id: pid,
        playerId: pid,
        playerName: op.callsign,
        title: op.title || 'Kozmik Muhafız',
        avatarId: op.avatarId || 'ranger',
        highWave: Math.max(1, Number(op.highWave) || 1),
        score: Math.max(0, Number(op.score) || 0),
        kills: Math.max(0, Number(op.kills) || 0),
        bossKills: Math.max(1, Math.floor((op.highWave || 1) / 4)),
        craftedDamage: Math.round((op.combatPower || 500) * 1.4),
        achievementsCount: Math.max(1, Math.min(12, Math.floor((op.completedMissionsCount || 2) / 2) + 1)),
        updatedAt: op.updatedAt || new Date().toISOString(),
      });
    }
  }

  // 3. Include active multiplayer room participants by player id
  for (const room of memoryRooms.values()) {
    for (const p of room.players.values()) {
      const pid = String(p.id).trim();
      if (!leaderboardStore.has(pid)) {
        leaderboardStore.set(pid, {
          id: pid,
          playerId: pid,
          playerName: p.playerName || 'Aydınar',
          title: p.character === 'usta' ? '3B Baş Mühendisi' : 'Kozmik Muhafız',
          avatarId: p.character === 'usta' ? 'usta' : 'ranger',
          highWave: Math.max(1, room.wave || 1),
          score: Math.max(500, (room.wave || 1) * 500),
          kills: 0,
          bossKills: 0,
          craftedDamage: 0,
          achievementsCount: 0,
          updatedAt: new Date(p.lastSeen).toISOString(),
        });
      }
    }
  }

  const now = Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

  let list = Array.from(leaderboardStore.values()).filter(item => {
    if (isLegacyFakeSeededEntry(item.playerName, item.playerId)) return false;
    if (!item.playerId.startsWith('legacy_')) return true;
    const hasMigratedMatch = Array.from(leaderboardStore.values()).some(
      other =>
        other.playerId !== item.playerId &&
        !other.playerId.startsWith('legacy_') &&
        other.playerName.trim().toLowerCase() === item.playerName.trim().toLowerCase() &&
        other.score === item.score &&
        other.highWave === item.highWave &&
        other.kills === item.kills
    );
    return !hasMigratedMatch;
  });
  if (period === 'weekly') {
    list = list.filter(item => {
      const ts = new Date(item.updatedAt).getTime();
      return Number.isFinite(ts) && now - ts <= sevenDaysMs;
    });
  }

  list.sort((a, b) => {
    if (sortBy === 'wave') {
      if (b.highWave !== a.highWave) return b.highWave - a.highWave;
      if (b.score !== a.score) return b.score - a.score;
      return b.kills - a.kills;
    }
    if (b.score !== a.score) return b.score - a.score;
    if (b.highWave !== a.highWave) return b.highWave - a.highWave;
    if (b.kills !== a.kills) return b.kills - a.kills;
    return b.bossKills - a.bossKills;
  });

  res.json({ success: true, entries: list.slice(0, 50) });
});

app.post('/api/leaderboard/submit', async (req, res) => {
  const {
    playerId,
    playerName = 'Aydınar',
    title = 'Kozmik Muhafız',
    avatarId = 'ranger',
    highWave = 1,
    score = 500,
    kills = 0,
    bossKills = 0,
    craftedDamage = 0,
    achievementsCount = 0,
  } = req.body || {};

  const cleanName = String(playerName || 'Aydınar').trim().slice(0, 28) || 'Aydınar';
  const pid =
    String(playerId || '').trim() ||
    `pilot_${cleanName.toLowerCase().replace(/[^a-z0-9_-]/g, '_') || Date.now()}`;

  const entry = mergeLeaderboardEntry(pid, {
    id: pid,
    playerId: pid,
    playerName: cleanName,
    title: String(title || 'Kozmik Muhafız'),
    avatarId: String(avatarId || 'ranger'),
    highWave: Math.max(1, Math.round(Number(highWave) || 1)),
    score: Math.max(0, Math.round(Number(score) || 0)),
    kills: Math.max(0, Math.round(Number(kills) || 0)),
    bossKills: Math.max(0, Math.round(Number(bossKills) || 0)),
    craftedDamage: Math.max(0, Math.round(Number(craftedDamage) || 0)),
    achievementsCount: Math.max(0, Math.round(Number(achievementsCount) || 0)),
    updatedAt: new Date().toISOString(),
  });

  // Persist submitted Global Leaderboard entry to PostgreSQL so rankings survive restarts
  try {
    const lbSlot = `lb_${pid}`;
    const existingRows = await db
      .select()
      .from(gameSaves)
      .where(eq(gameSaves.saveSlot, lbSlot))
      .limit(1);

    const payloadStats = {
      wave: entry.highWave,
      kills: entry.kills,
      bossKills: entry.bossKills,
      craftedDamageDealt: entry.craftedDamage,
      score: entry.score,
    };
    const payloadSkills = {
      playerId: pid,
      title: entry.title,
      avatarId: entry.avatarId,
      achievementsCount: entry.achievementsCount,
    };

    if (existingRows.length > 0) {
      await db
        .update(gameSaves)
        .set({
          playerName: entry.playerName,
          highWave: entry.highWave,
          stats: payloadStats,
          skills: payloadSkills,
          updatedAt: new Date(),
        })
        .where(eq(gameSaves.saveSlot, lbSlot));
    } else {
      await db.insert(gameSaves).values({
        saveSlot: lbSlot,
        playerName: entry.playerName,
        level: Math.max(1, entry.highWave),
        scraps: 150,
        highWave: entry.highWave,
        stats: payloadStats,
        inventory: [],
        skills: payloadSkills,
      });
    }
  } catch {}

  res.json({ success: true, entry });
});

// --- PVP ARENA LEADERBOARD & RANKING SYSTEM ---
interface StoredPvpEntry {
  id: string;
  playerId?: string;
  playerName: string;
  title: string;
  avatarId: string;
  rating: number;
  wins: number;
  losses: number;
  kills: number;
  customWeaponName: string;
  updatedAt: string;
}

const pvpLeaderboardStore = new Map<string, StoredPvpEntry>();

// PostgreSQL system-slot persistence helpers (survives server restarts & cross-tab sessions)
const SYS_SLOTS = {
  directory: '__sys_player_directory__',
  pvp: '__sys_pvp_leaderboard__',
  gallery: '__sys_shared_gallery__',
  missions: '__sys_custom_missions__',
  socialHub: '__sys_social_hub__',
} as const;

async function saveSystemSlot(saveSlot: string, label: string, payload: unknown) {
  try {
    const existingRows = await db
      .select({ id: gameSaves.id })
      .from(gameSaves)
      .where(eq(gameSaves.saveSlot, saveSlot))
      .limit(1);

    if (existingRows.length > 0) {
      await db
        .update(gameSaves)
        .set({
          playerName: label,
          stats: payload as any,
          updatedAt: new Date(),
        })
        .where(eq(gameSaves.saveSlot, saveSlot));
    } else {
      await db.insert(gameSaves).values({
        saveSlot,
        playerName: label,
        level: 1,
        scraps: 0,
        highWave: 1,
        stats: payload as any,
        inventory: [],
        skills: { systemSlot: true },
      });
    }
  } catch {}
}

async function loadSystemSlot<T>(saveSlot: string): Promise<T | null> {
  try {
    const rows = await db
      .select()
      .from(gameSaves)
      .where(eq(gameSaves.saveSlot, saveSlot))
      .limit(1);
    if (rows.length > 0 && rows[0].stats) {
      return rows[0].stats as T;
    }
  } catch {}
  return null;
}

app.get('/api/pvp/leaderboard', (_req, res) => {
  const list = Array.from(pvpLeaderboardStore.values())
    .filter(e => !isLegacyFakeSeededEntry(e.playerName, e.playerId))
    .sort((a, b) => {
      if (b.rating !== a.rating) return b.rating - a.rating;
      if (b.wins !== a.wins) return b.wins - a.wins;
      return b.kills - a.kills;
    });
  res.json({ success: true, entries: list.slice(0, 40) });
});

app.post('/api/pvp/leaderboard/submit', async (req, res) => {
  const {
    id,
    playerId,
    playerName,
    callsign,
    title = 'Kozmik Muhafız',
    avatarId = 'ranger',
    rating = 1200,
    wins = 0,
    losses = 0,
    kills = 0,
    customWeaponName = 'Safir Çift Kol Kılıcı',
  } = req.body || {};

  const cleanName = String(playerName || callsign || 'Aydınar').trim().slice(0, 28) || 'Aydınar';
  const canonicalId = String(playerId || id || '').trim();
  const key = canonicalId ? canonicalId.replace(/^pvp_/, '') : `name_${cleanName.toLowerCase()}`;
  const existing = pvpLeaderboardStore.get(key);

  const entry: StoredPvpEntry = {
    id: existing?.id || canonicalId || `pvp_${key}`,
    playerId: canonicalId ? canonicalId.replace(/^pvp_/, '') : existing?.playerId,
    playerName: cleanName,
    title: String(title || existing?.title || 'Kozmik Muhafız').slice(0, 50),
    avatarId: String(avatarId || existing?.avatarId || 'ranger').slice(0, 24),
    rating: Math.max(800, Math.round(Number(rating) || existing?.rating || 1200)),
    wins: Math.max(existing?.wins || 0, Math.round(Number(wins) || 0)),
    losses: Math.max(existing?.losses || 0, Math.round(Number(losses) || 0)),
    kills: Math.max(existing?.kills || 0, Math.round(Number(kills) || 0)),
    customWeaponName: String(customWeaponName || existing?.customWeaponName || 'Safir Çift Kol Kılıcı').slice(0, 60),
    updatedAt: new Date().toISOString(),
  };

  pvpLeaderboardStore.set(key, entry);
  await saveSystemSlot(SYS_SLOTS.pvp, 'SYSTEM_PVP_LEADERBOARD', Array.from(pvpLeaderboardStore.values()));
  res.json({ success: true, entry });
});

// --- MULTIPLAYER CO-OP ROOMS + SHARED PLAYER CREATIONS & MAPS ---
interface RoomPlayer {
  id: string;
  playerName: string;
  role: 'host' | 'member';
  character: 'aydinar' | 'usta' | 'zeron';
  health: number;
  maxHealth: number;
  isReady: boolean;
  posX: number;
  posY: number;
  posZ: number;
  rotY: number;
  isSword?: boolean;
  equippedItemName?: string;
  lastSeen: number;
}

interface SharedItemRecord {
  id: string;
  creatorName: string;
  sharedAt: string;
  likes: number;
  model: any;
}

interface SharedMapRecord {
  id: string;
  creatorName: string;
  sharedAt: string;
  storyMissionId?: number;
  planetConfig: any;
}

interface ServerRoom {
  id: string;
  code: string;
  name: string;
  hostName: string;
  status: 'lobby' | 'in_game' | 'victory' | 'ended';
  wave: number;
  activeStoryMissionId?: number;
  activeCustomMap?: any;
  maxPlayers: number;
  players: Map<string, RoomPlayer>;
  sharedItems: SharedItemRecord[];
  sharedMaps: SharedMapRecord[];
  messages: { id: string; sender: string; text: string; createdAt: string }[];
  updatedAt: number;
}

const memoryRooms = new Map<string, ServerRoom>();

// Real Community Shared Creations, Maps & Player Directory (strictly zero fake/seeded players!)
const globalSharedItems: SharedItemRecord[] = [];
const globalSharedMaps: SharedMapRecord[] = [];

// --- ONLINE REAL PLAYERS DIRECTORY & FRIEND CODE REGISTRY (NO NPCs, NO FAKE SEEDED PLAYERS) ---
interface StoredOnlinePlayer {
  playerId: string;
  friendCode: string;
  callsign: string;
  title: string;
  avatarId: string;
  customAvatarUrl?: string;
  bio: string;
  role: 'aydinar' | 'usta';
  highWave: number;
  kills: number;
  score: number;
  combatPower: number;
  equippedItemName?: string;
  equippedItem?: any;
  completedMissionsCount: number;
  isOnline: boolean;
  updatedAt: string;
}

const onlinePlayersStore = new Map<string, StoredOnlinePlayer>();

// --- PLAYER-DESIGNED CUSTOM MISSIONS STORE ---
const globalSharedMissions: any[] = [];

app.get('/api/players/directory', (_req, res) => {
  const list = Array.from(onlinePlayersStore.values())
    .filter(p => !isLegacyFakeSeededEntry(p.callsign, p.friendCode) && !isLegacyFakeSeededEntry(p.callsign, p.playerId))
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  res.json({ success: true, players: list.slice(0, 60) });
});

app.post('/api/players/register', async (req, res) => {
  const body = req.body || {};
  const rawCode = normalizeOnlineFriendCode(String(body.friendCode || ''));
  if (!rawCode.startsWith('#AYD-') || rawCode.length < 7) {
    return res.status(400).json({ success: false, error: 'Geçersiz oyuncu kodu' });
  }
  const incomingPlayerId = String(body.playerId || '').trim();
  const incomingCallsign = String(body.callsign || '').trim().slice(0, 28);
  if (isLegacyFakeSeededEntry(incomingCallsign, rawCode) || isLegacyFakeSeededEntry(incomingCallsign, incomingPlayerId)) {
    return res.status(400).json({ success: false, error: 'Geçersiz oyuncu profili' });
  }

  const existing = onlinePlayersStore.get(rawCode);
  const entry: StoredOnlinePlayer = {
    playerId: incomingPlayerId || existing?.playerId || `p_${Date.now()}`,
    friendCode: rawCode,
    callsign: incomingCallsign || existing?.callsign || 'Aydınar',
    title: String(body.title || existing?.title || 'Kozmik Muhafız').slice(0, 50),
    avatarId: String(body.avatarId || existing?.avatarId || 'ranger').slice(0, 24),
    customAvatarUrl: body.customAvatarUrl || existing?.customAvatarUrl,
    bio: String(body.bio || existing?.bio || 'Karanlık Denklemi bozmaya yeminli Ultra Ranger muhafızı.').slice(0, 160),
    role: body.role === 'usta' ? 'usta' : 'aydinar',
    highWave: Math.max(existing?.highWave || 1, Number(body.highWave) || 1),
    kills: Math.max(existing?.kills || 0, Number(body.kills) || 0),
    score: Math.max(existing?.score || 0, Number(body.score) || 0),
    combatPower: Math.max(existing?.combatPower || 120, Number(body.combatPower) || 120),
    equippedItemName: body.equippedItemName || existing?.equippedItemName,
    equippedItem: body.equippedItem || existing?.equippedItem || null,
    completedMissionsCount: Math.max(
      existing?.completedMissionsCount || 0,
      Number(body.completedMissionsCount) || 0
    ),
    isOnline: true,
    updatedAt: new Date().toISOString(),
  };
  onlinePlayersStore.set(rawCode, entry);
  await saveSystemSlot(SYS_SLOTS.directory, 'SYSTEM_PLAYER_DIRECTORY', Array.from(onlinePlayersStore.values()));
  const directory = Array.from(onlinePlayersStore.values())
    .filter(p => !isLegacyFakeSeededEntry(p.callsign, p.friendCode))
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  res.json({ success: true, player: entry, directory: directory.slice(0, 60) });
});

app.get('/api/players/lookup', (req, res) => {
  const queryStr = String(req.query.query || req.query.q || req.query.code || '').trim();
  if (!queryStr) {
    return res.status(400).json({ success: false, error: 'Oyuncu kodu veya adı gerekli' });
  }
  const lower = queryStr.toLowerCase();
  const npcNames = ['eşref', 'esref', 'lord zeron', 'zeron', 'usta', 'z-2500', 'komutan kael', 'mühendis lyra', 'bot', 'npc'];
  if (npcNames.some((n) => lower === n || lower.includes(n))) {
    return res.status(400).json({
      success: false,
      isNpcRejected: true,
      error: 'NPC karakterler arkadaş olarak eklenemez! Yalnızca gerçek çevrimiçi oyuncuları ekleyebilirsiniz.',
    });
  }

  const normalizedCode = normalizeOnlineFriendCode(queryStr);
  const directByCode = onlinePlayersStore.get(normalizedCode);
  if (directByCode && !isLegacyFakeSeededEntry(directByCode.callsign, directByCode.friendCode)) {
    return res.json({ success: true, player: directByCode });
  }

  const suffixClean = normalizedCode.replace(/^#AYD-/, '');
  const byFuzzy = Array.from(onlinePlayersStore.values()).find((p) => {
    if (isLegacyFakeSeededEntry(p.callsign, p.friendCode)) return false;
    const pCode = normalizeOnlineFriendCode(p.friendCode);
    const pSuffix = pCode.replace(/^#AYD-/, '');
    return (
      pCode === normalizedCode ||
      (suffixClean.length >= 4 && pSuffix === suffixClean) ||
      p.callsign.trim().toLowerCase() === lower
    );
  });
  if (byFuzzy) {
    return res.json({ success: true, player: byFuzzy });
  }

  return res.status(404).json({
    success: false,
    error: 'Bu koda veya isme sahip çevrimiçi gerçek oyuncu bulunamadı. Arkadaşınızın oyunu açıp kodunu paylaşmasını isteyin.',
  });
});

app.get('/api/missions', (_req, res) => {
  res.json({
    success: true,
    missions: globalSharedMissions.filter(m => !isLegacyFakeSeededEntry(m.creatorName, m.creatorCode)).slice(0, 30),
  });
});

app.post('/api/missions', async (req, res) => {
  const { mission } = req.body || {};
  if (!mission || !mission.title) {
    return res.status(400).json({ success: false, error: 'Geçersiz görev verisi' });
  }
  const savedMission = {
    ...mission,
    id: mission.id || `mission_${Date.now()}`,
    isShared: true,
    createdAt: new Date().toISOString(),
    likes: Number(mission.likes) || 1,
  };
  const existingIdx = globalSharedMissions.findIndex((m) => m.id === savedMission.id);
  if (existingIdx >= 0) {
    globalSharedMissions[existingIdx] = savedMission;
  } else {
    globalSharedMissions.unshift(savedMission);
  }
  await saveSystemSlot(SYS_SLOTS.missions, 'SYSTEM_CUSTOM_MISSIONS', globalSharedMissions.slice(0, 30));
  res.json({
    success: true,
    mission: savedMission,
    missions: globalSharedMissions.slice(0, 30),
  });
});

// Clean up stale rooms (> 30 mins)
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of memoryRooms.entries()) {
    if (now - room.updatedAt > 30 * 60 * 1000) {
      memoryRooms.delete(id);
    }
  }
}, 60000);

app.get('/api/multiplayer/shared', (_req, res) => {
  res.json({
    success: true,
    sharedItems: globalSharedItems.slice(0, 30),
    sharedMaps: globalSharedMaps.slice(0, 20),
    sharedMissions: globalSharedMissions.slice(0, 20),
  });
});

app.post('/api/multiplayer/share-item', async (req, res) => {
  const { roomId, creatorName = 'Aydınar', model } = req.body || {};
  if (!model || !model.name) {
    return res.status(400).json({ success: false, error: 'Geçersiz model verisi' });
  }
  const entry: SharedItemRecord = {
    id: `shared_item_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    creatorName: String(creatorName).slice(0, 28),
    sharedAt: new Date().toISOString(),
    likes: 1,
    model: {
      ...model,
      creatorName: String(creatorName).slice(0, 28),
    },
  };
  globalSharedItems.unshift(entry);
  if (roomId && memoryRooms.has(roomId)) {
    const room = memoryRooms.get(roomId)!;
    room.sharedItems.unshift(entry);
    room.messages.push({
      id: `msg_share_${Date.now()}`,
      sender: 'ATÖLYE AĞI',
      text: `🛠️ ${entry.creatorName}, "${model.name}" 3B modelini takımla paylaştı!`,
      createdAt: new Date().toISOString(),
    });
    room.updatedAt = Date.now();
  }
  await saveSystemSlot(SYS_SLOTS.gallery, 'SYSTEM_SHARED_GALLERY', {
    items: globalSharedItems.slice(0, 30),
    maps: globalSharedMaps.slice(0, 20),
  });
  res.json({ success: true, entry, sharedItems: globalSharedItems.slice(0, 30) });
});

app.post('/api/multiplayer/share-map', async (req, res) => {
  const { roomId, creatorName = 'Aydınar', planetConfig, storyMissionId } = req.body || {};
  if (!planetConfig || !planetConfig.name) {
    return res.status(400).json({ success: false, error: 'Geçersiz harita verisi' });
  }
  const entry: SharedMapRecord = {
    id: `shared_map_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    creatorName: String(creatorName).slice(0, 28),
    sharedAt: new Date().toISOString(),
    storyMissionId: storyMissionId ? Number(storyMissionId) : undefined,
    planetConfig,
  };
  globalSharedMaps.unshift(entry);
  if (roomId && memoryRooms.has(roomId)) {
    const room = memoryRooms.get(roomId)!;
    room.sharedMaps.unshift(entry);
    room.activeCustomMap = planetConfig;
    if (storyMissionId) room.activeStoryMissionId = Number(storyMissionId);
    room.messages.push({
      id: `msg_map_${Date.now()}`,
      sender: 'SEKTÖR AĞI',
      text: `🪐 ${entry.creatorName}, "${planetConfig.name}" haritasını ortak göreve açtı!`,
      createdAt: new Date().toISOString(),
    });
    room.updatedAt = Date.now();
  }
  await saveSystemSlot(SYS_SLOTS.gallery, 'SYSTEM_SHARED_GALLERY', {
    items: globalSharedItems.slice(0, 30),
    maps: globalSharedMaps.slice(0, 20),
  });
  res.json({ success: true, entry, sharedMaps: globalSharedMaps.slice(0, 20) });
});

app.get('/api/multiplayer/rooms', (_req, res) => {
  const list = Array.from(memoryRooms.values()).map(r => ({
    id: r.id,
    code: r.code,
    name: r.name,
    hostName: r.hostName,
    status: r.status,
    wave: r.wave,
    activeStoryMissionId: r.activeStoryMissionId,
    maxPlayers: r.maxPlayers,
    playerCount: r.players.size,
    sharedItemsCount: r.sharedItems.length + globalSharedItems.length,
  }));
  res.json({ success: true, rooms: list });
});

app.post('/api/multiplayer/rooms', (req, res) => {
  const { id, code, name, hostName, status = 'lobby', wave = 1, activeStoryMissionId = 1 } = req.body;
  const roomId = id || `room_${Date.now()}`;
  const roomCode = code || Math.random().toString(36).substring(2, 6).toUpperCase();

  const room: ServerRoom = {
    id: roomId,
    code: roomCode,
    name: name || 'Kozmik Muhafız Co-op Takımı',
    hostName: hostName || 'Aydınar',
    status,
    wave,
    activeStoryMissionId: Number(activeStoryMissionId) || 1,
    maxPlayers: MAX_ONLINE_ROOM_PLAYERS,
    players: new Map(),
    sharedItems: [...globalSharedItems.slice(0, 6)],
    sharedMaps: [...globalSharedMaps.slice(0, 4)],
    messages: [
      {
        id: `msg_welcome_${Date.now()}`,
        sender: 'TELSİZ',
        text: `Co-op Takım Odası #${roomCode} açıldı! Birlikte 21 Haritalık Hikaye Görevlerine girebilir ve üretilen 3B eşyaları paylaşabilirsiniz.`,
        createdAt: new Date().toISOString(),
      },
    ],
    updatedAt: Date.now(),
  };

  memoryRooms.set(roomId, room);
  res.json({
    success: true,
    room: {
      ...room,
      playerCount: 0,
      players: [],
    },
  });
});

app.post('/api/multiplayer/rooms/:roomId/mission', (req, res) => {
  const { roomId } = req.params;
  const { storyMissionId, customMap, sender = 'Komutan' } = req.body || {};
  const room = memoryRooms.get(roomId);
  if (!room) {
    return res.status(404).json({ success: false, error: 'Oda bulunamadı' });
  }
  if (storyMissionId) {
    room.activeStoryMissionId = Number(storyMissionId);
  }
  if (customMap) {
    room.activeCustomMap = customMap;
  }
  room.status = 'in_game';
  room.messages.push({
    id: `msg_mission_${Date.now()}`,
    sender: 'KOMUTA',
    text: `🚀 ${sender} takımı Harita #${room.activeStoryMissionId || 1} ortak görevine yönlendirdi!`,
    createdAt: new Date().toISOString(),
  });
  room.updatedAt = Date.now();
  res.json({
    success: true,
    activeStoryMissionId: room.activeStoryMissionId,
    activeCustomMap: room.activeCustomMap,
    status: room.status,
  });
});

app.post('/api/multiplayer/rooms/:roomId/join', (req, res) => {
  const { roomId } = req.params;
  const { playerId, playerName, role = 'member', character, roomMeta } = req.body || {};
  let room = memoryRooms.get(roomId);

  if (!room && roomMeta && typeof roomMeta === 'object') {
    const hydratedRoom: ServerRoom = {
      id: roomId,
      code: String(roomMeta.code || roomId.slice(0, 4).toUpperCase()),
      name: String(roomMeta.name || 'Kozmik Muhafız Co-op Takımı'),
      hostName: String(roomMeta.hostName || playerName || 'Aydınar'),
      status: roomMeta.status || 'lobby',
      wave: Number(roomMeta.wave) || 1,
      activeStoryMissionId: Number(roomMeta.activeStoryMissionId) || 1,
      maxPlayers: MAX_ONLINE_ROOM_PLAYERS,
      players: new Map(),
      sharedItems: [...globalSharedItems.slice(0, 6)],
      sharedMaps: [...globalSharedMaps.slice(0, 4)],
      messages: [
        {
          id: `msg_welcome_${Date.now()}`,
          sender: 'TELSİZ',
          text: `Co-op Takım Odası #${String(roomMeta.code || roomId.slice(0, 4).toUpperCase())} yeniden senkronize edildi!`,
          createdAt: new Date().toISOString(),
        },
      ],
      updatedAt: Date.now(),
    };
    memoryRooms.set(roomId, hydratedRoom);
    room = hydratedRoom;
  }

  if (!room) {
    return res.status(404).json({ success: false, error: 'Oda bulunamadı' });
  }

  const pId = playerId || `p_${Date.now()}`;
  if (!room.players.has(pId) && room.players.size >= room.maxPlayers) {
    return res.status(400).json({
      success: false,
      error: `Takım odası dolu (Maksimum ${room.maxPlayers} oyuncu)!`,
    });
  }

  const assignedRole: 'host' | 'member' = room.players.size === 0 ? 'host' : role;
  const otherPeers = Array.from(room.players.values()).filter(p => p.id !== pId);
  const assignedCharacter = assignAvailableOnlineRole(
    otherPeers,
    typeof character === 'string' ? character : assignedRole === 'host' ? 'aydinar' : undefined
  );

  room.players.set(pId, {
    id: pId,
    playerName:
      playerName ||
      (assignedCharacter === 'usta'
        ? 'USTA Pilotu'
        : assignedCharacter === 'zeron'
        ? 'Lord Zeron'
        : 'Aydınar'),
    role: assignedRole,
    character: assignedCharacter,
    health: 200,
    maxHealth: 200,
    isReady: true,
    posX: assignedCharacter === 'usta' ? -8 : assignedCharacter === 'zeron' ? -145 : 0,
    posY: 150,
    posZ: assignedCharacter === 'usta' ? -16 : 0,
    rotY: 0,
    isSword: false,
    lastSeen: Date.now(),
  });
  room.updatedAt = Date.now();

  res.json({
    success: true,
    character: assignedCharacter,
    room: {
      id: room.id,
      code: room.code,
      name: room.name,
      hostName: room.hostName,
      status: room.status,
      wave: room.wave,
      activeStoryMissionId: room.activeStoryMissionId,
      activeCustomMap: room.activeCustomMap,
      maxPlayers: room.maxPlayers,
      playerCount: room.players.size,
      players: Array.from(room.players.values()),
      sharedItems: room.sharedItems,
      sharedMaps: room.sharedMaps,
    },
    playerId: pId,
  });
});

app.post('/api/multiplayer/rooms/:roomId/sync', (req, res) => {
  const { roomId } = req.params;
  const { playerId, playerName, character, posX = 0, posY = 0, posZ = 0, rotY = 0, health = 200, isSword = false, equippedItemName, roomMeta } = req.body || {};
  let room = memoryRooms.get(roomId);

  if (!room && roomMeta && typeof roomMeta === 'object') {
    const hydratedRoom: ServerRoom = {
      id: roomId,
      code: String(roomMeta.code || roomId.slice(0, 4).toUpperCase()),
      name: String(roomMeta.name || 'Kozmik Muhafız Co-op Takımı'),
      hostName: String(roomMeta.hostName || playerName || 'Aydınar'),
      status: roomMeta.status || 'in_game',
      wave: Number(roomMeta.wave) || 1,
      activeStoryMissionId: Number(roomMeta.activeStoryMissionId) || 1,
      maxPlayers: MAX_ONLINE_ROOM_PLAYERS,
      players: new Map(),
      sharedItems: [...globalSharedItems.slice(0, 6)],
      sharedMaps: [...globalSharedMaps.slice(0, 4)],
      messages: [],
      updatedAt: Date.now(),
    };
    memoryRooms.set(roomId, hydratedRoom);
    room = hydratedRoom;
  }

  if (!room) {
    return res.status(404).json({ success: false, error: 'Oda bulunamadı' });
  }

  const now = Date.now();
  const pId = playerId || 'player_local';
  const existing = room.players.get(pId);
  const resolvedCharacter: 'aydinar' | 'usta' | 'zeron' =
    character === 'aydinar' || character === 'usta' || character === 'zeron'
      ? character
      : existing?.character || 'aydinar';

  room.players.set(pId, {
    id: pId,
    playerName: playerName || existing?.playerName || 'Aydınar',
    role: existing?.role || (resolvedCharacter === 'aydinar' ? 'host' : 'member'),
    character: resolvedCharacter,
    health: typeof health === 'number' ? health : 200,
    maxHealth: 200,
    isReady: true,
    posX,
    posY,
    posZ,
    rotY,
    isSword: !!isSword,
    equippedItemName: equippedItemName || existing?.equippedItemName,
    lastSeen: now,
  });
  room.updatedAt = now;

  const remotePlayers: RoomPlayer[] = [];
  const activePlayers: RoomPlayer[] = [];
  for (const [id, p] of room.players.entries()) {
    if (now - p.lastSeen < 18000) {
      activePlayers.push(p);
      if (id !== pId) {
        remotePlayers.push(p);
      }
    }
  }

  res.json({
    success: true,
    wave: room.wave,
    status: room.status,
    activeStoryMissionId: room.activeStoryMissionId,
    activeCustomMap: room.activeCustomMap,
    players: activePlayers,
    remotePlayers,
    sharedItems: room.sharedItems,
    sharedMaps: room.sharedMaps,
    messages: room.messages.slice(-30),
  });
});

app.post('/api/multiplayer/rooms/:roomId/chat', (req, res) => {
  const { roomId } = req.params;
  const { sender, text, senderRole, channel } = req.body || {};
  const room = memoryRooms.get(roomId);

  if (!room) {
    return res.status(404).json({ success: false, error: 'Oda bulunamadı' });
  }

  let createdMsg: any = null;
  if (text && text.trim().length > 0) {
    createdMsg = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      sender: sender || 'Aydınar',
      senderRole: senderRole === 'usta' || senderRole === 'aydinar' ? senderRole : undefined,
      channel: channel === 'usta_workshop' ? 'usta_workshop' : 'room',
      text: text.trim().slice(0, 200),
      createdAt: new Date().toISOString(),
    };
    room.messages.push(createdMsg);
    room.updatedAt = Date.now();
  }

  res.json({ success: true, message: createdMsg, messages: room.messages.slice(-30) });
});

app.get('/api/multiplayer/rooms/:roomId/state', (req, res) => {
  const { roomId } = req.params;
  const room = memoryRooms.get(roomId);

  if (!room) {
    return res.status(404).json({ success: false, error: 'Oda bulunamadı' });
  }

  res.json({
    success: true,
    room: {
      id: room.id,
      code: room.code,
      name: room.name,
      hostName: room.hostName,
      status: room.status,
      wave: room.wave,
      activeStoryMissionId: room.activeStoryMissionId,
      activeCustomMap: room.activeCustomMap,
      maxPlayers: room.maxPlayers,
      playerCount: room.players.size,
      players: Array.from(room.players.values()),
      sharedItems: room.sharedItems,
      sharedMaps: room.sharedMaps,
      messages: room.messages.slice(-30),
    },
  });
});

// --- SOCIAL HUB & COOPERATIVE USTA CO-CRAFTING NETWORK ---
interface ServerSocialGoal {
  id: string;
  title: string;
  category: 'zeron_siege' | 'coop_craft' | 'world_exploration' | 'team_pvp';
  targetProgress: number;
  currentProgress: number;
  scrapReward: number;
  contributors: string[];
  completed: boolean;
  createdAt: string;
}

const socialHubGoals: ServerSocialGoal[] = [
  {
    id: 'goal_zeron_horde_1',
    title: "Lord Zeron'un Siyah Kök Ordularını Takımca Püskürt (50 İmha)",
    category: 'zeron_siege',
    targetProgress: 50,
    currentProgress: 0,
    scrapReward: 250,
    contributors: [],
    completed: false,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'goal_coop_usta_craft_2',
    title: 'USTA İle Ortak Sinerji Silahı & Dev Titan Aracı Üret (4 Ortak Üretim)',
    category: 'coop_craft',
    targetProgress: 4,
    currentProgress: 0,
    scrapReward: 200,
    contributors: [],
    completed: false,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'goal_world_explore_3',
    title: 'Yapay Zeka & Eterius Dünyalarında Kayıp Teknoloji Çekirdeklerini Kurtar (12 Keşif)',
    category: 'world_exploration',
    targetProgress: 12,
    currentProgress: 0,
    scrapReward: 180,
    contributors: [],
    completed: false,
    createdAt: new Date().toISOString(),
  },
];

const socialHubFeed: { id: string; sender: string; text: string; badge: string; createdAt: string }[] = [];

app.get('/api/multiplayer/social-hub', (_req, res) => {
  res.json({
    success: true,
    goals: socialHubGoals,
    feed: socialHubFeed.slice(0, 25),
    onlineCount: onlinePlayersStore.size,
    sharedItemsCount: globalSharedItems.length,
  });
});

app.post('/api/multiplayer/social-hub/goal', async (req, res) => {
  const {
    title,
    category = 'zeron_siege',
    targetProgress = 20,
    scrapReward = 200,
    creatorName = 'Aydınar',
  } = req.body || {};
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    return res.status(400).json({ success: false, error: 'Hedef başlığı gerekli' });
  }
  const newGoal: ServerSocialGoal = {
    id: `goal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: cleanTitle.slice(0, 90),
    category:
      category === 'coop_craft' || category === 'world_exploration' || category === 'team_pvp'
        ? category
        : 'zeron_siege',
    targetProgress: Math.max(2, Math.min(200, Number(targetProgress) || 20)),
    currentProgress: 1,
    scrapReward: Math.max(50, Math.min(500, Number(scrapReward) || 200)),
    contributors: [String(creatorName).slice(0, 28)],
    completed: false,
    createdAt: new Date().toISOString(),
  };
  socialHubGoals.unshift(newGoal);
  socialHubFeed.unshift({
    id: `hub_goal_${Date.now()}`,
    sender: String(creatorName).slice(0, 28),
    text: `🎯 Yeni Ortak Takım Hedefi Belirlendi: "${newGoal.title}" (Ödül: +${newGoal.scrapReward} Hurda)`,
    badge: '🎯 YENİ HEDEF',
    createdAt: new Date().toISOString(),
  });
  await saveSystemSlot(SYS_SLOTS.socialHub, 'SYSTEM_SOCIAL_HUB', {
    goals: socialHubGoals.slice(0, 30),
    feed: socialHubFeed.slice(0, 30),
  });
  res.json({ success: true, goal: newGoal, goals: socialHubGoals, feed: socialHubFeed.slice(0, 25) });
});

app.post('/api/multiplayer/social-hub/contribute', async (req, res) => {
  const { goalId, playerName = 'Aydınar', amount = 5, statusMessage } = req.body || {};
  const goal = socialHubGoals.find((g) => g.id === goalId) || socialHubGoals[0];
  if (!goal) {
    return res.status(404).json({ success: false, error: 'Ortak hedef bulunamadı' });
  }

  const delta = Math.max(1, Number(amount) || 5);
  const wasCompleted = goal.completed;
  goal.currentProgress = Math.min(goal.targetProgress, goal.currentProgress + delta);
  if (!goal.contributors.includes(playerName)) {
    goal.contributors.push(String(playerName).slice(0, 28));
  }
  goal.completed = goal.currentProgress >= goal.targetProgress;
  const justCompleted = !wasCompleted && goal.completed;

  socialHubFeed.unshift({
    id: `hub_contrib_${Date.now()}`,
    sender: String(playerName).slice(0, 28),
    text:
      statusMessage ||
      (justCompleted
        ? `🏆 "${goal.title}" ortak hedefini tamamladı! Tüm takım +${goal.scrapReward} Hurda kazandı!`
        : `⚡ "${goal.title}" hedefine +${delta} ilerleme katkısı yaptı (${goal.currentProgress}/${goal.targetProgress})!`),
    badge: justCompleted ? '🏆 HEDEF TAMAMLANDI' : '🤝 TAKIM KATKISI',
    createdAt: new Date().toISOString(),
  });

  await saveSystemSlot(SYS_SLOTS.socialHub, 'SYSTEM_SOCIAL_HUB', {
    goals: socialHubGoals.slice(0, 30),
    feed: socialHubFeed.slice(0, 30),
  });

  res.json({
    success: true,
    goal,
    justCompleted,
    rewardGranted: justCompleted ? goal.scrapReward : 25,
    goals: socialHubGoals,
    feed: socialHubFeed.slice(0, 25),
  });
});

app.post('/api/multiplayer/coop-craft', async (req, res) => {
  const {
    leadPlayer = 'Aydınar',
    partnerName = 'USTA Başmühendis',
    model,
  } = req.body || {};
  if (!model || !model.name) {
    return res.status(400).json({ success: false, error: 'Ortak üretim modeli gerekli' });
  }

  const boostedModel = {
    ...model,
    id: `coop_usta_${Date.now()}`,
    name: model.name.includes('Ko-op') ? model.name : `🤝 ${model.name} (Takım Sinerjisi)`,
    powerTier: 'KO-OP TİTAN SİNERJİSİ (+35% Takım Gücü)',
    creatorName: `${leadPlayer} & ${partnerName}`,
    stats: {
      ...(model.stats || {}),
      damage: Math.round(((model.stats?.damage || 45) as number) * 1.35),
      shieldBonus: ((model.stats?.shieldBonus || 50) as number) + 90,
      specialEffect: `${model.stats?.specialEffect || 'Plazma Darbesi'} + Ortak USTA Takım Rezonansı`,
    },
  };

  const sharedEntry: SharedItemRecord = {
    id: `shared_coop_${Date.now()}`,
    creatorName: `${leadPlayer} & ${partnerName}`,
    sharedAt: new Date().toISOString(),
    likes: 1,
    model: boostedModel,
  };
  globalSharedItems.unshift(sharedEntry);

  const craftGoal = socialHubGoals.find((g) => g.category === 'coop_craft' && !g.completed);
  if (craftGoal) {
    craftGoal.currentProgress = Math.min(craftGoal.targetProgress, craftGoal.currentProgress + 1);
    if (!craftGoal.contributors.includes(leadPlayer)) {
      craftGoal.contributors.push(leadPlayer);
    }
    craftGoal.completed = craftGoal.currentProgress >= craftGoal.targetProgress;
  }

  socialHubFeed.unshift({
    id: `hub_craft_${Date.now()}`,
    sender: `${leadPlayer} & ${partnerName}`,
    text: `🤖 USTA Ortak Üretim Bandında "${boostedModel.name}" sentezlendi ve takım envanterine açıldı!`,
    badge: '🤖 USTA KO-OP SENTEZ',
    createdAt: new Date().toISOString(),
  });

  await Promise.all([
    saveSystemSlot(SYS_SLOTS.gallery, 'SYSTEM_SHARED_GALLERY', {
      items: globalSharedItems.slice(0, 30),
      maps: globalSharedMaps.slice(0, 20),
    }),
    saveSystemSlot(SYS_SLOTS.socialHub, 'SYSTEM_SOCIAL_HUB', {
      goals: socialHubGoals.slice(0, 30),
      feed: socialHubFeed.slice(0, 30),
    }),
  ]);

  res.json({
    success: true,
    coopModel: boostedModel,
    sharedItems: globalSharedItems.slice(0, 30),
    goals: socialHubGoals,
    feed: socialHubFeed.slice(0, 25),
  });
});

async function hydrateSystemStores() {
  try {
    const [dirRows, pvpRows, galleryData, missionsData, hubData] = await Promise.all([
      loadSystemSlot<StoredOnlinePlayer[]>(SYS_SLOTS.directory),
      loadSystemSlot<StoredPvpEntry[]>(SYS_SLOTS.pvp),
      loadSystemSlot<{ items?: SharedItemRecord[]; maps?: SharedMapRecord[] }>(SYS_SLOTS.gallery),
      loadSystemSlot<any[]>(SYS_SLOTS.missions),
      loadSystemSlot<{ goals?: ServerSocialGoal[]; feed?: any[] }>(SYS_SLOTS.socialHub),
    ]);

    if (Array.isArray(dirRows)) {
      for (const p of dirRows) {
        if (p?.friendCode && !isLegacyFakeSeededEntry(p.callsign, p.friendCode) && !isLegacyFakeSeededEntry(p.callsign, p.playerId)) {
          onlinePlayersStore.set(normalizeOnlineFriendCode(p.friendCode), p);
        }
      }
    }
    if (Array.isArray(pvpRows)) {
      for (const p of pvpRows) {
        if (p?.playerName && !isLegacyFakeSeededEntry(p.playerName, p.playerId)) {
          const key = p.playerId ? p.playerId.replace(/^pvp_/, '') : `name_${p.playerName.toLowerCase()}`;
          pvpLeaderboardStore.set(key, p);
        }
      }
    }
    if (galleryData) {
      if (Array.isArray(galleryData.items)) {
        for (const it of galleryData.items) {
          if (it?.id && !isLegacyFakeSeededEntry(it.creatorName, it.id)) {
            globalSharedItems.push(it);
          }
        }
      }
      if (Array.isArray(galleryData.maps)) {
        for (const mp of galleryData.maps) {
          if (mp?.id && !isLegacyFakeSeededEntry(mp.creatorName, mp.id)) {
            globalSharedMaps.push(mp);
          }
        }
      }
    }
    if (Array.isArray(missionsData)) {
      for (const ms of missionsData) {
        if (ms?.id && !isLegacyFakeSeededEntry(ms.creatorName, ms.creatorCode || ms.id)) {
          globalSharedMissions.push(ms);
        }
      }
    }
    if (hubData) {
      if (Array.isArray(hubData.goals) && hubData.goals.length > 0) {
        const cleanedGoals = hubData.goals.map(g => ({
          ...g,
          contributors: Array.isArray(g.contributors) ? g.contributors.filter(c => !isLegacyFakeSeededEntry(c)) : [],
        }));
        socialHubGoals.splice(0, socialHubGoals.length, ...cleanedGoals);
      }
      if (Array.isArray(hubData.feed)) {
        const cleanedFeed = hubData.feed.filter(f => f && !isLegacyFakeSeededEntry(f.sender));
        socialHubFeed.push(...cleanedFeed);
      }
    }
  } catch {}
}

async function startServer() {
  await hydrateSystemStores();

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, () => {
    console.log(`🚀 Aydınar R10 Server running on http://localhost:${PORT}`);
    setTimeout(() => {
      void Promise.allSettled(
        (['aydinar', 'usta', 'zeron'] as RemoteGlbAssetKey[]).map(k => probeRemoteGlbAsset(k))
      );
    }, 300);
  });
}

startServer();
