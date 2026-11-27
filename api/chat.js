const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const DEFAULT_CHAT_MODEL = 'nvidia/nemotron-3.5-bolt-e4b';
const DEFAULT_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
const DEFAULT_VOICE = 'Leda';
const ELEVEN_VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // Rachel (ElevenLabs premade)
const ELEVEN_MODEL_ID = 'eleven_turbo_v2_5';

const TTS_MODEL_CHAIN = [
  'gemini-3.1-flash-tts-preview',
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts'
];

function getKeys() {
  const list = [];
  const push = k => { if (k && !list.includes(k)) list.push(k); };
  (process.env.GEMINI_API_KEYS || '').split(',').forEach(s => push(s.trim()));
  (process.env.GEMINI_API_KEY || '').split(',').forEach(s => push(s.trim()));
  for (let i = 2; i <= 6; i++) push((process.env['GEMINI_API_KEY_' + i] || '').trim());
  return list.filter(Boolean);
}

function parseBody(req) {
  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  return body;
}

function pcmToWav(pcm, sampleRate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/* ---------- BRAIN LOADER ---------- */
let brainCache = null;
let brainCacheTime = 0;
const BRAIN_TTL = 5 * 60 * 1000;

async function loadKnowledge() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) return '';
  try {
    const r = await fetch(url + '/storage/v1/object/authenticated/kb/knowledge.md', {
      headers: { Authorization: 'Bearer ' + key, apikey: key }
    });
    return r.ok ? (await r.text()).trim() : '';
  } catch (e) {
    return '';
  }
}

async function loadBrain(host) {
  const now = Date.now();
  if (brainCache && now - brainCacheTime < BRAIN_TTL) return brainCache;

  try {
    const base = 'https://' + host;
    const [insRes, knowledge] = await Promise.all([
      fetch(base + '/instructions.txt'),
      loadKnowledge()
    ]);

    const instructions = insRes.ok ? (await insRes.text()).trim() : '';

    brainCache = [
      'You are Quix. Follow these instructions exactly.',
      '',
      '=== INSTRUCTIONS ===',
      instructions,
      '',
      '=== KNOWLEDGE ===',
      knowledge
    ].join('\n');
    brainCacheTime = now;
    return brainCache;
  } catch (e) {
    return brainCache || 'You are Quix.';
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function nvidiaChat(system, messages) {
  const key = (process.env.NVIDIA_API_KEY || '').trim();
  if (!key) return { ok: false, error: { status: 500, message: 'Missing NVIDIA_API_KEY in Vercel env.' } };

  let last = { status: 500, message: 'NVIDIA request failed.' };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(NVIDIA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({
          model: DEFAULT_CHAT_MODEL,
          messages: [{ role: 'system', content: system }, ...messages],
          temperature: 0.8,
          top_p: 0.95,
          max_tokens: 1024
        })
      });

      const data = await response.json().catch(() => ({}));
      if (response.ok) return { ok: true, data };

      last = {
        status: response.status,
        message: (data && data.error && data.error.message) || data.detail || 'NVIDIA error.'
      };
      if (response.status === 429 || response.status >= 500) { await sleep(700); continue; }
      break;
    } catch (e) {
      last = { status: 500, message: 'Network error.' };
      break;
    }
  }
  return { ok: false, error: last };
}

async function elevenTts(text) {
  const key = (process.env.ELEVENLABS_API_KEY || '').trim();
  if (!key) return null;
  try {
    const response = await fetch(
      'https://api.elevenlabs.io/v1/text-to-speech/' + ELEVEN_VOICE_ID + '?output_format=mp3_44100_128',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'xi-api-key': key, Accept: 'audio/mpeg' },
        body: JSON.stringify({ text: text.slice(0, 5000), model_id: ELEVEN_MODEL_ID })
      }
    );
    if (!response.ok) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch (e) {
    return null;
  }
}

async function geminiPost(path, payload, keys) {
  let last = { status: 500, message: 'All keys failed.' };

  for (const key of keys) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch('https://generativelanguage.googleapis.com/v1beta/' + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(payload)
        });

        const data = await response.json();

        if (response.ok) return { ok: true, data };

        last = { status: response.status, message: (data && data.error && data.error.message) || 'Gemini error.' };

        if (response.status === 429 || response.status === 503) {
          await new Promise(r => setTimeout(r, 700));
          continue;
        }
        break;
      } catch (e) {
        last = { status: 500, message: 'Network error.' };
        break;
      }
    }
    if (last.status !== 429 && last.status !== 503) break;
  }

  return { ok: false, error: last };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });

  const keys = getKeys();
  const body = parseBody(req);

  if (body.mode === 'models') {
    if (!keys.length) return res.status(500).json({ error: 'Missing GEMINI_API_KEY(S) in Vercel env.' });
    try {
      const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
        headers: { 'x-goog-api-key': keys[0] }
      });

      const data = await response.json();
      if (!response.ok) return res.status(response.status).json({ error: (data && data.error && data.error.message) || 'Model list failed.' });

      const models = (data.models || []).map(m => ({
        id: String(m.name || '').replace('models/', ''),
        methods: m.supportedGenerationMethods || []
      }));

      const chat = models
        .filter(m => m.id && m.methods.includes('generateContent') && !/tts|imagen|embedding|aqa|translate/.test(m.id))
        .map(m => m.id);

      const tts = models.filter(m => m.id && m.id.includes('tts')).map(m => m.id);

      return res.status(200).json({ chat, tts });
    } catch (e) {
      return res.status(500).json({ error: 'Could not fetch model list.' });
    }
  }

  if (body.mode === 'tts') {
    const text = String(body.text || '').trim();
    const voice = String(body.voice || DEFAULT_VOICE).trim();

    if (!text) return res.status(400).json({ error: 'No text to speak.' });

    const mp3 = await elevenTts(text);
    if (mp3 && mp3.length) {
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(mp3);
    }

    if (!keys.length) return res.status(500).json({ error: 'ElevenLabs failed and no GEMINI_API_KEY(S) for fallback.' });

    const requested = String(body.model || DEFAULT_TTS_MODEL).trim();
    const modelChain = [requested, ...TTS_MODEL_CHAIN].filter((m, i, a) => m && a.indexOf(m) === i);

    const sentences = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [text];
    const chunks = [];
    let current = '';
    for (const s of sentences) {
      if ((current + s).length > 450 && current.length > 0) { chunks.push(current.trim()); current = s; }
      else current += s;
    }
    if (current.trim()) chunks.push(current.trim());

    let allPcm = Buffer.alloc(0);
    let finalSampleRate = 24000;

    for (let ci = 0; ci < chunks.length; ci++) {
      if (ci > 0) await new Promise(r => setTimeout(r, 200));

      for (const model of modelChain) {
        const result = await geminiPost('models/' + encodeURIComponent(model) + ':generateContent', {
          contents: [{ parts: [{ text: chunks[ci] }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
          }
        }, keys);

        if (!result.ok) continue;

        const parts = (result.data.candidates && result.data.candidates[0] && result.data.candidates[0].content && result.data.candidates[0].content.parts) || [];
        const part = parts.find(p => p.inlineData && p.inlineData.data);
        if (!part) continue;

        const mime = part.inlineData.mimeType || '';
        const rateMatch = mime.match(/rate=(\d+)/);
        finalSampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;

        allPcm = Buffer.concat([allPcm, Buffer.from(part.inlineData.data, 'base64')]);
        break;
      }
    }

    if (!allPcm.length) return res.status(502).json({ error: 'Gemini returned no audio.' });

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(pcmToWav(allPcm, finalSampleRate));
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];

  const history = messages
    .filter(m => m && typeof m.text === 'string' && m.text.trim())
    .slice(-16)
    .map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.text.trim().slice(0, 2000)
    }));

  if (!history.length) return res.status(400).json({ error: 'No message received.' });

  const brain = await loadBrain(req.headers.host);

  const result = await nvidiaChat(brain, history);

  if (!result.ok) return res.status(result.error.status).json({ error: result.error.message });

  let reply = String((result.data.choices && result.data.choices[0] && result.data.choices[0].message && result.data.choices[0].message.content) || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .trim();

  if (!reply) reply = 'I could not get that.';

  return res.status(200).json({ reply });
};
