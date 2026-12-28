export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  const { prompt = '', energy, model: falModel, image_size, num_inference_steps, refImages, aspect, useGoogle, seedream, restore, editMode, maskImage } = req.body;
  // Radieren, Erweitern, Glätten nach dem Strecken und Restaurieren kommen ohne eigene Anweisung aus
  if (!prompt && !restore && !['erase', 'expand', 'fix'].includes(editMode)) { res.status(400).json({ error: 'prompt required' }); return; }

  const googleKey = process.env.GOOGLE_KEY;
  const falKey = process.env.FAL_KEY;
  const hasRefImages = refImages && Array.isArray(refImages) && refImages.length > 0;
  const hasMask = typeof maskImage === 'string' && maskImage.startsWith('data:');
  // Mit Referenzbildern: Modelle ausdrücklich auf das Bild verpflichten, sonst malen sie oft eine neue Szene
  const editPrompts = {
    edit:   'Edit the attached image. Apply the requested change clearly and visibly – the result must look noticeably different in exactly that respect; a nearly identical image is a failure. Everything the change does not concern stays as it is (face and identity, lighting, colors, painting style, background, and – unless the change requires otherwise – composition and framing). If the change concerns the body, proportions, height, build or pose, really redraw the person with the new proportions; adjust pose, composition and framing as far as needed for that. Always fill the entire canvas edge to edge with the scene: no empty, blank, padded, letterboxed or plain single-color areas. Do not add other images, insets, borders or text. Requested change: ',
    mask:   'The second attached image is a mask: its white area marks a region of the first image. Apply the requested change clearly and visibly in that region – the result must look noticeably different there; a nearly identical region is a failure. Keep everything outside the marked region unchanged. Requested change: ',
    fix:    'Retouch the attached image so that it looks completely natural. It was deliberately stretched vertically to make the figure taller and slimmer: keep exactly these taller proportions, the framing, pose, identity, colors and style. Only repair what looks distorted (face, eyes, hands, shoes, round objects) and any visible seams. Fill the whole canvas, no borders. ',
    erase:  'Remove whatever lies in the region marked white in the second image (the mask) from the first image and fill that region naturally with the surrounding background, so no trace remains. Keep everything else exactly unchanged. ',
    expand: 'The first attached image has empty border areas, marked white in the second image (the mask). Fill them by seamlessly continuing the scene with matching style, lighting and perspective. Keep the original central content exactly unchanged. ',
  };
  const refPrompt = !hasRefImages ? prompt
    : editPrompts[editMode] ? editPrompts[editMode] + prompt
    : 'Use the attached reference image(s) for the identity of the person (face, hair) and for the overall style. Follow the instruction below exactly: wherever it asks for something different from the reference (pose, body shape, clothing, setting, mood …), apply it clearly, even if the result then differs from the reference. Do not simply copy the reference. Instruction: ' + prompt;
  // Für das Flux-Füllmodell: nur beschreiben, was im markierten Bereich entstehen soll
  const fillPrompt = editMode === 'erase' ? 'clean, natural background that seamlessly matches the surroundings' + (prompt ? '. ' + prompt : '')
    : editMode === 'expand' ? 'seamless natural continuation of the scene, same style, lighting and perspective' + (prompt ? '. ' + prompt : '')
    : prompt;

  // Google Gemini Bildmodelle – erster Name ist der aktuelle, danach Ersatz falls (noch) nicht verfügbar
  const visionModels = {
    nano:  ['gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image'],
    flash: ['gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3.1-flash-image-preview'],
    pro:   ['gemini-3-pro-image', 'gemini-3-pro-image-preview'],
  };

  // fal.ai Flux Modelle
  const falModels = {
    nano:  'fal-ai/flux/schnell',
    flash: 'fal-ai/flux-pro/v1.1',
    pro:   'fal-ai/flux-2-pro',
  };

  // fal.ai Flux Modelle, die Referenzbilder verstehen
  const falRefModels = {
    nano:  'fal-ai/flux-pro/kontext/multi',
    flash: 'fal-ai/flux-pro/kontext/multi',
    pro:   'fal-ai/flux-2-pro/edit',
  };

  const visionCandidates = visionModels[energy] || visionModels.flash;
  let visionModel = visionCandidates[0];
  const validAspects = ['1:1','16:9','9:16','3:2','4:3','2:3','3:4'];
  const aspectRatio = validAspects.includes(aspect) ? aspect : null;
  // Seedream kann jedes Seitenverhältnis (z. B. nach dem Strecken 1024:1137)
  const anyAspect = /^\d+:\d+$/.test(aspect || '') ? aspect : aspectRatio;

  // Gemini-Bildaufruf: unbekannte Modellnamen überspringen und den nächsten Ersatz nehmen
  async function callGeminiImage(parts) {
    let result;
    for (const m of visionCandidates) {
      visionModel = m;
      result = await callGeminiModel(parts);
      const msg = result.data?.error?.message || '';
      const unknown = result.r.status === 404 || /not found|not supported|is not available|no longer available|deprecated/i.test(msg);
      if (result.r.ok || !unknown) return result;
      console.warn('Gemini-Modell nicht verfügbar, nehme Ersatz:', m, msg);
    }
    return result;
  }

  // Ein Modell aufrufen: erst mit Seitenverhältnis, bei Ablehnung ohne
  async function callGeminiModel(parts) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${visionModel}:generateContent?key=${googleKey}`;
    // Einstellbare Google-Filter auf die großzügigste Stufe (Googles feste Bildregeln bleiben trotzdem)
    const SAFETY_OFF = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT']
      .map(category => ({ category, threshold: 'BLOCK_NONE' }));
    let withSafety = true;
    const make = (withAspect) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        ...(withSafety ? { safetySettings: SAFETY_OFF } : {}),
        generationConfig: {
          responseModalities: ['IMAGE', 'TEXT'],
          ...(withAspect && aspectRatio ? { imageConfig: { aspectRatio } } : {})
        }
      })
    });
    let r = await fetch(url, make(true));
    let data = await r.json();
    if (!r.ok && r.status === 400 && /safety|threshold|harm/i.test(data?.error?.message || '')) {
      console.warn('Filter-Einstellung abgelehnt, neuer Versuch ohne:', data?.error?.message);
      withSafety = false; r = await fetch(url, make(true)); data = await r.json();
    }
    if (!r.ok && aspectRatio && r.status === 400) {
      console.warn('Seitenverhältnis abgelehnt, neuer Versuch ohne:', data?.error?.message);
      r = await fetch(url, make(false));
      data = await r.json();
    }
    return { r, data };
  }
  const useFalModel = falModel || falModels[energy] || falModels.nano;

  // fal.ai-Aufruf: ohne Referenzbilder Text-zu-Bild, mit Referenzbildern Kontext/Edit
  // fal-Filter auf Wunsch des Nutzers so großzügig wie möglich (Standard 2 schwärzte harmlose Pin-up-Bilder):
  // Filterstufe 6 (1 = am strengsten) und ohne Nachkontrolle; lehnt ein Modell das ab, nächste Stufe
  const SAFETY_STEPS = [{ safety_tolerance: '6', enable_safety_checker: false }, { safety_tolerance: '5', enable_safety_checker: false }, {}];
  async function callFal() {
    let model, body;
    if (hasRefImages && hasMask) {
      // Echtes Bereichs-Füllen: nur der weiße Teil der Maske wird neu gemalt
      model = 'fal-ai/flux-pro/v1/fill';
      body = { prompt: fillPrompt, image_url: refImages[0], mask_url: maskImage, num_images: 1, output_format: 'png' };
    } else if (hasRefImages) {
      model = falRefModels[energy] || falRefModels.nano;
      const image_urls = refImages.slice(0, 4);
      // Ein einzelnes Bild: normale Kontext-Variante statt der experimentellen Mehrbild-Version
      if (model.includes('kontext') && image_urls.length === 1) {
        model = 'fal-ai/flux-pro/kontext';
        body = { prompt: refPrompt, image_url: image_urls[0], num_images: 1, ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}) };
      } else body = model.includes('kontext')
        ? { prompt: refPrompt, image_urls, num_images: 1, ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}) }
        : { prompt: refPrompt, image_urls, image_size: image_size || 'auto' };
    } else {
      model = useFalModel;
      const steps = energy === 'pro' ? 28 : energy === 'flash' ? 28 : 4;
      body = {
        prompt,
        image_size: image_size || { width: 512, height: 512 },
        num_inference_steps: num_inference_steps || steps,
        num_images: 1
      };
    }
    let r, data;
    for (const safety of SAFETY_STEPS) {
      r = await fetch(`https://fal.run/${model}`, {
        method: 'POST',
        headers: { 'Authorization': `Key ${falKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...safety })
      });
      data = await r.json();
      // Nur bei abgelehnter Filter-Einstellung die nächste Stufe probieren
      if (r.ok || ![400, 422].includes(r.status) || !/safety|tolerance|checker/i.test(JSON.stringify(data))) break;
      console.warn('fal lehnt Filter-Einstellung ab, nächste Stufe:', JSON.stringify(safety));
    }
    if (!r.ok) {
      const d = data?.detail || data?.error || 'fal.ai Fehler';
      throw new Error(typeof d === 'string' ? d : JSON.stringify(d));
    }
    // Hat der Jugendschutz-Filter von fal angeschlagen, liefert fal ein schwarzes Bild → stattdessen klare Meldung
    if (Array.isArray(data?.has_nsfw_concepts) && data.has_nsfw_concepts.some(Boolean))
      throw new Error('Der Inhaltsfilter von Flux hat das Bild blockiert (es wäre schwarz geworden). Bitte die Anweisung entschärfen oder Alibaba versuchen.');
    return { ...data, source: hasRefImages ? 'flux-ref' : 'flux', model };
  }

  // ── Seedream (ByteDance) über fal.ai: neuester Name zuerst, ältere als Ersatz ──
  // Stufe = Bildgröße: Nano ~1 MP, Flash ~2,4 MP (beide 0,03 $), Pro ~4,2 MP (0,0525 $); Seedream verlangt mind. 921 600 Pixel
  const seedreamModels = ['bytedance/seedream/v5.5', 'bytedance/seedream/v5/pro', 'fal-ai/bytedance/seedream/v4.5'];
  function seedreamSize() {
    const [a, b] = (anyAspect || '1:1').split(':').map(Number);
    const px = { nano: 1024 * 1024, flash: 1536 * 1536, pro: 2048 * 2048 }[energy] || 1536 * 1536;
    const r16 = v => Math.round(v / 16) * 16;
    let w = r16(Math.sqrt(px * a / b)), h = r16(Math.sqrt(px * b / a));
    while (w * h < 921600) { w += 16; h = r16(w * b / a); }
    return { width: w, height: h };
  }
  async function callSeedream() {
    // Mit Referenz: Edit-Modell, Maske als zweites Bild (wie bei Gemini); ohne Referenz: Text zu Bild
    const image_urls = hasRefImages ? [...refImages.slice(0, 9), ...(hasMask ? [maskImage] : [])] : null;
    const base = { prompt: hasRefImages ? refPrompt : prompt, image_size: seedreamSize(), num_images: 1, output_format: 'jpeg', enable_safety_checker: false, ...(image_urls ? { image_urls } : {}) };
    let last;
    for (const m of seedreamModels) {
      const model = m + (hasRefImages ? '/edit' : '/text-to-image');
      const r = await fetch(`https://fal.run/${model}`, {
        method: 'POST', headers: { 'Authorization': `Key ${falKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(base)
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        if (Array.isArray(data?.has_nsfw_concepts) && data.has_nsfw_concepts.some(Boolean))
          throw new Error('Der Inhaltsfilter von Seedream hat das Bild blockiert. Bitte die Anweisung entschärfen oder ein anderes Bildprogramm versuchen.');
        return { ...data, source: hasRefImages ? 'seedream-ref' : 'seedream', model };
      }
      const d = data?.detail || data?.error || 'HTTP ' + r.status;
      last = new Error(typeof d === 'string' ? d : JSON.stringify(d));
      // Unbekanntes Modell → nächster Ersatz; jeder andere Fehler zählt sofort
      if (!(r.status === 404 || /not found|does not exist|unknown/i.test(last.message))) throw last;
      console.warn('Seedream-Modell nicht verfügbar, nehme Ersatz:', model, last.message);
    }
    throw last;
  }
  // ── Restaurieren: echte Restaurier-Programme bei fal, die nichts neu malen (Format und Ausschnitt bleiben) ──
  // Schnell = SeedVR (2-fach, ~0,1–1 Cent), Gründlich = Clarity (Details neu herausarbeiten, ~3 Cent je Megapixel)
  if (restore) {
    if (!falKey) { res.status(500).json({ error: 'FAL_KEY fehlt' }); return; }
    if (!hasRefImages) { res.status(400).json({ error: 'Kein Bild zum Restaurieren' }); return; }
    const thorough = restore === 'thorough';
    const model = thorough ? 'fal-ai/clarity-upscaler' : 'fal-ai/seedvr/upscale/image';
    // Neutraler Text: nichts über Körper oder Kleidung, nur Bildqualität
    const body = thorough
      ? { image_url: refImages[0], prompt: 'masterpiece, best quality, highres, sharp fine details, faithful restoration of the original artwork, original colors', upscale_factor: 1, creativity: 0.25, resemblance: 0.85, enable_safety_checker: false }
      : { image_url: refImages[0], upscale_mode: 'factor', upscale_factor: 2, output_format: 'jpg', enable_safety_checker: false };
    try {
      const r = await fetch(`https://fal.run/${model}`, { method: 'POST', headers: { 'Authorization': `Key ${falKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await r.json().catch(() => ({}));
      const url = data?.image?.url || data?.images?.[0]?.url;
      if (r.ok && url) { res.status(200).json({ images: [{ url }], source: 'restore', model }); return; }
      const raw = JSON.stringify(data?.detail || data?.error || 'HTTP ' + r.status);
      res.status(500).json({ error: /content_policy|flagged/i.test(raw)
        ? 'Die Eingangskontrolle von fal.ai hat das Bild abgelehnt (automatischer Prüfer, ' + (raw.match(/"categories":\[([^\]]*)\]/)?.[1] || 'ohne Angabe') + '). Ein Versuch mit der anderen Restaurier-Art kann trotzdem klappen.'
        : 'Restaurieren: ' + raw.slice(0, 300) });
    } catch (e) { res.status(500).json({ error: 'Restaurieren: ' + e.message }); }
    return;
  }

  if (seedream) {
    if (!falKey) { res.status(500).json({ error: 'FAL_KEY fehlt' }); return; }
    try { res.status(200).json(await callSeedream()); }
    catch (e) { res.status(500).json({ error: 'Seedream: ' + e.message }); }
    return;
  }

  // Flux gewählt → wirklich Flux, auch mit Referenzbildern
  if (useGoogle === false && falKey) {
    try {
      res.status(200).json(await callFal());
    } catch(e) {
      res.status(500).json({ error: 'fal.ai: ' + e.message });
    }
    return;
  }

  // Google gewählt mit Referenzbildern → Gemini
  if (hasRefImages && googleKey) {
    let gReason = '';
    try {
      const parts = [{ text: refPrompt }];
      refImages.slice(0, 4).forEach(img => {
        const base64 = img.includes(',') ? img.split(',')[1] : img;
        let mime = 'image/jpeg';
        if (img.startsWith('data:image/png')) mime = 'image/png';
        else if (img.startsWith('data:image/webp')) mime = 'image/webp';
        parts.push({ inlineData: { data: base64, mimeType: mime } });
      });
      if (hasMask) parts.push({ inlineData: { data: maskImage.split(',')[1], mimeType: 'image/png' } });

      console.log('Referenzbilder:', refImages.length, '→ Google', visionModel);

      const { r, data } = await callGeminiImage(parts);
      if (!r.ok) {
        console.warn('Google Referenzbild Fehler:', r.status, data?.error?.message);
        gReason = data?.error?.message || '';
      } else {
        // Kein Bild: Grund merken (Filter-Block oder Erklärungstext von Gemini)
        const c = data.candidates?.[0];
        gReason = data.promptFeedback?.blockReason || (c?.finishReason && c.finishReason !== 'STOP' ? c.finishReason : '')
          || (c?.content?.parts || []).map(p => p.text || '').join(' ').trim();
        const part = data.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
        if (part?.inlineData?.data) {
          res.status(200).json({
            images: [{ url: `data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data}` }],
            source: 'google-ref',
            model: visionModel
          });
          return;
        }
      }
    } catch(e) {
      console.warn('Google Referenzbild Fehler:', e.message);
    }
    // Wenn Google fehlschlägt bei Referenzbildern → Fehler zurückgeben
    res.status(500).json({ 
      error: 'Gemini hat kein Bild geliefert' + (/SAFETY|PROHIBITED|BLOCK/i.test(gReason) ? ' – der Inhaltsfilter von Google hat es abgelehnt' : gReason ? ' (Grund: ' + gReason.slice(0, 200) + ')' : '') + '. Bitte Flux oder Alibaba versuchen.' 
    });
    return;
  }

  // Ohne Referenzbilder: gewählter Generator
  // Versuch Google Gemini
  if (googleKey) {
    try {
      const parts = [{ text: prompt }];
      const { r, data } = await callGeminiImage(parts);
      if (r.ok) {
        const part = data.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
        if (part?.inlineData?.data) {
          res.status(200).json({
            images: [{ url: `data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data}` }],
            source: 'google',
            model: visionModel
          });
          return;
        }
      }
      console.warn('Google Bild Fehler:', data?.error?.message);
    } catch(e) {
      console.warn('Google Bild Fehler:', e.message);
    }
  }

  // Fallback: fal.ai Flux (nur ohne Referenzbilder)
  if (falKey) {
    try {
      res.status(200).json(await callFal());
      return;
    } catch(e) {
      res.status(500).json({ error: 'fal.ai: ' + e.message });
      return;
    }
  }

  res.status(500).json({ error: 'Kein Bildgenerator verfügbar' });
}
