// Voice input: speech to text through ElevenLabs Scribe. Works for English, Hindi and Hinglish.
import { Router, Request, Response } from 'express';
import { quotaState, incrementUsage } from '../services/quota';
import { recordUsage } from '../services/costs';

export const voiceRouter = Router();
const MAX_BYTES = 10 * 1024 * 1024;  // 3 minutes of 16 kHz WAV from the editor, or longer compressed audio
const MODEL = process.env.ELEVENLABS_STT_MODEL || 'scribe_v2';

voiceRouter.post('/transcribe', async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const key = process.env.ELEVENLABS_API_KEY || '';
  if (!key) return res.status(503).json({ error: 'Voice input is not switched on yet.' });

  const { audio, mimeType, language } = req.body || {};
  if (!audio || typeof audio !== 'string') return res.status(400).json({ error: 'Send the recording as base64 in "audio".' });
  const buf = Buffer.from(audio.replace(/^data:[^,]+,/, ''), 'base64');
  if (!buf.length) return res.status(400).json({ error: 'The recording is empty.' });
  if (buf.length > MAX_BYTES) return res.status(413).json({ error: 'Recording is too long. Keep it under 3 minutes.' });

  const q = await quotaState(userId);
  if (!q.ok) return res.status(429).json({ error: 'You have reached your plan limit for now. Upgrade on devmind.singhjitech.com for more.' });

  try {
    const type = String(mimeType || 'audio/webm');
    const form = new FormData();
    form.append('file', new Blob([buf], { type }), 'speech.' + (type.includes('mp4') ? 'mp4' : type.includes('wav') ? 'wav' : 'webm'));
    form.append('model_id', MODEL);
    form.append('tag_audio_events', 'false');
    const lang = String(language || '').toLowerCase();
    if (lang === 'hi' || lang === 'hin') form.append('language_code', 'hin');
    else if (lang === 'en' || lang === 'eng') form.append('language_code', 'eng');

    const r = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST', headers: { 'xi-api-key': key }, body: form, signal: AbortSignal.timeout(90_000),
    });
    const data: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data?.detail?.message || data?.detail || `ElevenLabs returned ${r.status}`;
      return res.status(502).json({ error: 'Could not transcribe: ' + (typeof msg === 'string' ? msg : JSON.stringify(msg)) });
    }
    const words: any[] = Array.isArray(data.words) ? data.words : [];
    const seconds = words.length ? Number(words[words.length - 1].end || 0) : buf.length / 16000;
    // $0.22 per hour of audio, counted in the same budget as AI tokens (1 token-equivalent = $1 per 1M).
    recordUsage({ prompt_tokens: 0, completion_tokens: Math.ceil((seconds / 3600) * 0.22 * 1_000_000 / 1.2) });
    await incrementUsage(userId, 'voice');
    res.json({ text: String(data.text || '').trim(), language: data.language_code || null, seconds: Math.round(seconds) });
  } catch (e: any) {
    res.status(502).json({ error: e?.name === 'TimeoutError' ? 'Transcription took too long. Try a shorter recording.' : (e.message || 'Transcription failed') });
  }
});
