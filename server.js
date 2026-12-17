import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import compression from 'compression';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_TIMEOUT_MS = 15000;
const MAX_CACHE_ENTRIES = 200;
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX = 8;

const SYSTEM_PROMPT = fs.readFileSync(path.join(__dirname, 'prompt.txt'), 'utf8').trim();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(compression());
app.use(express.json({ limit: '4kb' }));

app.use((err, _req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Votre message est trop long.' });
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ error: 'Requête invalide.' });
  }
  return next(err);
});

const publicDir = path.join(__dirname, 'public');
app.use(
  express.static(publicDir, {
    maxAge: '1d',
    etag: true,
    setHeaders(res, filePath) {
      if (filePath.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      } else if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
      }
    },
  })
);

const ipBuckets = new Map();
const responseCache = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const existing = ipBuckets.get(ip) || [];
  const active = existing.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);

  if (active.length >= RATE_LIMIT_MAX) {
    ipBuckets.set(ip, active);
    return true;
  }

  active.push(now);
  ipBuckets.set(ip, active);

  if (ipBuckets.size > 2000) {
    for (const [key, list] of ipBuckets.entries()) {
      const valid = list.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
      if (valid.length === 0) {
        ipBuckets.delete(key);
      } else {
        ipBuckets.set(key, valid);
      }
    }
  }

  return false;
}

function normalizeQuestion(question) {
  return question.trim().toLowerCase().replace(/\s+/g, ' ');
}

function getCached(key) {
  if (!responseCache.has(key)) return null;
  const cached = responseCache.get(key);
  responseCache.delete(key);
  responseCache.set(key, cached);
  return cached;
}

function setCached(key, value) {
  if (responseCache.has(key)) {
    responseCache.delete(key);
  }
  responseCache.set(key, value);
  if (responseCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey !== undefined) {
      responseCache.delete(oldestKey);
    }
  }
}

function sanitizeAdvice(data) {
  if (!data || typeof data !== 'object') return null;

  const explication = typeof data.explication === 'string' ? data.explication.trim() : '';
  const rawConseils = Array.isArray(data.conseils) ? data.conseils : [];
  const rawPrecautions = Array.isArray(data.precautions) ? data.precautions : [];

  const conseils = rawConseils
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, 3);

  const precautions = rawPrecautions
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, 3);

  const urgence =
    data.urgence === 'faible' || data.urgence === 'moyenne' || data.urgence === 'haute'
      ? data.urgence
      : 'moyenne';

  if (!explication || conseils.length !== 3 || precautions.length < 2) {
    return null;
  }

  return { explication, conseils, precautions, urgence };
}

async function callGeminiAdvice(apiKey, question, signal) {
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  if (GEMINI_MODEL.startsWith('gemini-2.5')) {
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: question,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        temperature: 0.4,
        maxOutputTokens: 600,
        thinkingConfig: { thinkingBudget: 0 },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            explication: { type: Type.STRING },
            conseils: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              minItems: 3,
              maxItems: 3,
            },
            precautions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              minItems: 2,
              maxItems: 3,
            },
            urgence: {
              type: Type.STRING,
              enum: ['faible', 'moyenne', 'haute'],
            },
          },
          required: ['explication', 'conseils', 'precautions', 'urgence'],
        },
        abortSignal: signal,
      },
    });
    return typeof response?.text === 'string' ? response.text.trim() : '';
  }

  const thinkingLevel = GEMINI_MODEL.includes('lite') ? 'minimal' : 'low';
  const interaction = await ai.interactions.create(
    {
      model: GEMINI_MODEL,
      input: question,
      system_instruction: SYSTEM_PROMPT,
      store: false,
      generation_config: {
        thinking_level: thinkingLevel,
        max_output_tokens: 600,
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            explication: { type: 'string' },
            conseils: {
              type: 'array',
              items: { type: 'string' },
            },
            precautions: {
              type: 'array',
              items: { type: 'string' },
            },
            urgence: {
              type: 'string',
              enum: ['faible', 'moyenne', 'haute'],
            },
          },
          required: ['explication', 'conseils', 'precautions', 'urgence'],
        },
      },
    },
    { signal }
  );

  return typeof interaction?.output_text === 'string' ? interaction.output_text.trim() : '';
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/conseil', async (req, res) => {
  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(clientIp)) {
    return res.status(429).json({
      error: 'Trop de demandes. Patientez une minute avant de réessayer.',
    });
  }

  const rawQuestion = req.body?.question;
  if (typeof rawQuestion !== 'string') {
    return res.status(400).json({
      error: 'Écrivez au moins une phrase pour décrire le problème.',
    });
  }

  const question = rawQuestion.trim();
  if (question.length < 8) {
    return res.status(400).json({
      error: 'Écrivez au moins une phrase pour décrire le problème.',
    });
  }

  if (question.length > 500) {
    return res.status(400).json({
      error: 'Votre description ne doit pas dépasser 500 caractères.',
    });
  }

  const cacheKey = normalizeQuestion(question);
  const cached = getCached(cacheKey);
  if (cached) {
    return res.json(cached);
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return res.status(503).json({
      error: 'Service temporairement indisponible.',
    });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

  try {
    const timeoutGuard = new Promise((_, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => reject(new Error('Request timeout')),
        { once: true }
      );
    });

    const text = await Promise.race([
      callGeminiAdvice(apiKey, question, controller.signal),
      timeoutGuard,
    ]);

    const parsed = sanitizeAdvice(JSON.parse(text));

    if (!parsed) {
      return res.status(502).json({
        error: 'Réponse temporairement indisponible.',
      });
    }

    setCached(cacheKey, parsed);
    return res.json(parsed);
  } catch (err) {
    const reason = err?.name || 'Error';
    console.error(`Gemini call error (${reason})`);
    return res.status(503).json({
      error: 'Service temporairement indisponible.',
    });
  } finally {
    clearTimeout(timeoutId);
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.use((_err, _req, res, _next) => {
  res.status(500).json({ error: 'Service temporairement indisponible.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ApiConseil Togo écoute sur le port ${PORT} (modèle: ${GEMINI_MODEL})`);
});
