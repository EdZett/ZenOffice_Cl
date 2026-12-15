// TTS Proxy – wählbare Stimme, danach Ersatzkette (neueste Google-Modelle zuerst, ElevenLabs vor Neural2)
// Google: PCM-Rohdaten → WAV-Datei · ElevenLabs (fal.ai): MP3-Link
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  const { text, voice } = req.body;
  if (!text) { res.status(400).json({ error: 'text required' }); return; }

  const key = process.env.GOOGLE_KEY;
  const falKey = process.env.FAL_KEY;
  if (!key && !falKey) { res.status(500).json({ error: 'GOOGLE_KEY nicht konfiguriert' }); return; }

  // Sprechweise für Rasalgethi (Wunschtext des Nutzers, wörtlich)
  const RASAL_STYLE = 'Read in a deep, sonorous, old-sounding, warm, and welcoming baritone tone. Speak at a calm, unhurried pace, using subtle variations in pitch, gentle emphasis on key words, and deliberate, thoughtful pauses to build quiet tension and keep the listener captivated. Keep the delivery intimate, soothing, and natural—never theatrical or monotonous.';

  // Wählbare Stimmen
  const voices = {
    g38:  { type: 'google', model: 'gemini-3.8-flash-tts',         voiceName: 'Kore',    label: 'Kore' },
    g38l: { type: 'google', model: 'gemini-3.8-flash-lite-tts',    voiceName: 'Sulafat', label: 'Sulafat' },
    g38r: { type: 'google', model: 'gemini-3.8-flash-tts',         voiceName: 'Rasalgethi', label: 'Rasalgethi', style: RASAL_STYLE },
    // gleiche Männerstimme mit dem Lite-Modell – stiller Ersatz, bevor eine andere Stimme einspringt
    g38rl:{ type: 'google', model: 'gemini-3.8-flash-lite-tts',    voiceName: 'Rasalgethi', label: 'Rasalgethi', style: RASAL_STYLE },
    // ElevenLabs Joy: nicht mehr in der Auswahl, nur noch stiller Ersatz (anderer Anbieter, falls Google ausfällt)
    elj:  { type: 'eleven', model: 'fal-ai/elevenlabs/tts/turbo-v2.5', voiceName: 'DsY1TMHF6R6uylNq96bs', label: 'Joy' },
  };
  // Gewählte Stimme zuerst, dann Ersatz in der Reihenfolge der Lieblingsstimmen
  const order = [voice, voice === 'g38r' && 'g38rl', 'g38l', 'g38', 'elj'].filter((v, i, a) => voices[v] && a.indexOf(v) === i);
  const input = text.substring(0, 5000);

  // PCM → WAV (24 kHz, mono, 16 Bit)
  function pcmToWav(pcmBuffer) {
    const sampleRate = 24000, numChannels = 1, bitsPerSample = 16;
    const wav = Buffer.alloc(44 + pcmBuffer.length);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcmBuffer.length, 4); wav.write('WAVE', 8);
    wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(numChannels, 22); wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * numChannels * bitsPerSample / 8, 28);
    wav.writeUInt16LE(numChannels * bitsPerSample / 8, 32); wav.writeUInt16LE(bitsPerSample, 34);
    wav.write('data', 36); wav.writeUInt32LE(pcmBuffer.length, 40); pcmBuffer.copy(wav, 44);
    return wav;
  }
  // Audio-Daten irgendwo in der Antwort finden (generateContent und Interactions liefern unterschiedlich verschachtelt)
  function findAudio(o) {
    if (!o || typeof o !== 'object') return null;
    const mime = o.mimeType || o.mime_type || '';
    const data = o.data || o.audio_data;
    if (typeof data === 'string' && data.length > 100 && (/audio/i.test(mime) || !mime)) return { data, mime };
    for (const v of Object.values(o)) { const f = findAudio(v); if (f) return f; }
    return null;
  }

  async function google(v) {
    if (!key) throw new Error('kein GOOGLE_KEY');
    // Interactions-Schnittstelle: Die 3.8-Stimmen lesen das Textfeld wörtlich vor – die Sprechweise
    // gehört deshalb ins eigene Feld speech_metadata.style (laut Google-Anleitung), nie in den Text.
    async function interactions() {
      const part = { type: 'text', text: input };
      if (v.style) part.annotations = [{ type: 'speech_metadata', style: v.style }];
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          model: v.model,
          input: [{ type: 'user_input', content: [part] }],
          response_format: { type: 'audio' },
          generation_config: { speech_config: [{ voice: v.voiceName }] }
        })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'HTTP ' + r.status);
      return d;
    }
    // Klassischer Weg (nur reiner Text, ohne Sprechweise)
    async function classic() {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${v.model}:generateContent?key=${key}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: input }] }],
          generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: v.voiceName } } } }
        })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'HTTP ' + r.status);
      return d;
    }
    // Mit Sprechweise zuerst Interactions, sonst wie bisher zuerst der klassische Weg
    const ways = v.style ? [interactions, classic] : [classic, interactions];
    let data, err;
    for (const way of ways) {
      try { data = await way(); if (findAudio(data)) break; err = new Error('kein Audio in Antwort'); }
      catch (e) { err = e; console.warn(v.model, way.name, e.message); }
      data = null;
    }
    if (!data) throw err;
    const audio = findAudio(data);
    if (!audio) throw new Error('kein Audio in Antwort');
    const buf = Buffer.from(audio.data, 'base64');
    const isWav = buf.slice(0, 4).toString() === 'RIFF';
    return { audioContent: (isWav ? buf : pcmToWav(buf)).toString('base64'), mime: 'audio/wav' };
  }

  async function eleven(v) {
    if (!falKey) throw new Error('kein FAL_KEY');
    const r = await fetch(`https://fal.run/${v.model}`, {
      method: 'POST', headers: { 'Authorization': `Key ${falKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input, voice: v.voiceName, language_code: 'de', stability: 0.5, similarity_boost: 0.75 })
    });
    const data = await r.json();
    if (!r.ok) { const d = data?.detail || data?.error; throw new Error(typeof d === 'string' ? d : JSON.stringify(d) || 'HTTP ' + r.status); }
    if (!data?.audio?.url) throw new Error('kein Audio-Link');
    // Als Link zurückgeben: MP3 längerer Texte passt nicht ins Antwortlimit
    return { audioUrl: data.audio.url, mime: data.audio.content_type || 'audio/mpeg' };
  }

  const errors = [];
  for (const id of order) {
    const v = voices[id];
    try {
      const out = v.type === 'google' ? await google(v) : await eleven(v);
      console.log('TTS Erfolg:', v.label);
      res.status(200).json({ ...out, source: v.model, voice: id, label: v.label, fallback: id !== voice });
      return;
    } catch (e) {
      console.warn(v.label, 'Fehler:', e.message);
      errors.push(v.label + ': ' + e.message);
    }
  }

  res.status(500).json({ error: 'Keine Stimme verfügbar – ' + errors.join(' · ') });
}
