/* H&J's Recipe Box: shared engine.
   Loaded by the app page AND the background service worker (sw.js), so recipes can
   finish building after you leave the app. No DOM or localStorage in here. */
'use strict';

/* ---------- Storage: IndexedDB (recipes, jobs, settings) ---------- */
const RBDB = (() => {
  let dbp;
  function open(){
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('recipe-box', 2);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('recipes')) db.createObjectStore('recipes', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.onblocked = () => rej(new Error('Close other copies of the app and reopen it.'));
    });
    return dbp;
  }
  async function tx(store, mode, fn){
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode); const s = t.objectStore(store);
      const out = fn(s);
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  }
  const api = store => ({
    all: () => tx(store, 'readonly', s => s.getAll()),
    get: id => tx(store, 'readonly', s => s.get(id)),
    put: v => tx(store, 'readwrite', s => s.put(v)),
    del: id => tx(store, 'readwrite', s => s.delete(id)),
  });
  return {
    recipes: api('recipes'),
    jobs: api('jobs'),
    kvGet: async (k, d) => { const v = await tx('kv', 'readonly', s => s.get(k)); return v === undefined ? d : v; },
    kvSet: (k, v) => tx('kv', 'readwrite', s => s.put(v, k)),
  };
})();

/* ---------- Small helpers ---------- */
const rbUid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function findUrl(s){ const m = String(s || '').match(/https?:\/\/[^\s"'<>]+/i); return m ? m[0].replace(/[).,]+$/, '') : ''; }
function platformOf(url){
  const u = (url || '').toLowerCase();
  if (/youtube\.com|youtu\.be/.test(u)) return 'YouTube';
  if (/tiktok\.com/.test(u)) return 'TikTok';
  if (/instagram\.com/.test(u)) return 'Instagram';
  if (/facebook\.com|fb\.watch|fb\.com/.test(u)) return 'Facebook';
  if (/pinterest\./.test(u)) return 'Pinterest';
  return u ? 'Website' : 'Text';
}
function youtubeId(url){
  const m = String(url).match(/(?:youtu\.be\/|v=|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

/* ---------- Gemini (free tier) ---------- */
const API = 'https://generativelanguage.googleapis.com/v1beta';
const getSettings = () => RBDB.kvGet('settings', { key: '', model: '' });

// Models to try, best first. Free quotas differ by model, so we fall back down the list.
async function modelList(key){
  const s = await getSettings();
  if (s.model) return [s.model];
  const cached = await RBDB.kvGet('modelList', null);
  if (cached && cached.t > Date.now() - 86400000) return cached.list;
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  if (!r.ok){
    let msg = `Error ${r.status}`; try { msg = (await r.json()).error?.message || msg; } catch {}
    if (/API key/i.test(msg)) throw new Error('Your Gemini key looks wrong. Check it in Settings ⚙️.');
    throw new Error(msg);
  }
  const j = await r.json();
  const ver = n => { const m = n.match(/gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };
  const all = (j.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''))
    .filter(n => /^gemini-[\d.]+-flash/.test(n) && !/image|tts|audio|live|embed|exp|thinking|cyber|\d{3}$/.test(n));
  // full Flash before Lite; stable before preview; newest first
  all.sort((a, b) => (/lite/.test(a) - /lite/.test(b)) || (/preview/.test(a) - /preview/.test(b)) || (ver(b) - ver(a)));
  const list = [...new Set([...all, 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])].slice(0, 6);
  await RBDB.kvSet('modelList', { t: Date.now(), list });
  return list;
}

// Speed: keep "thinking" low. Recipes are extraction, not deep reasoning.
function speedConfig(model){
  const v = parseFloat((model.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  if (v >= 3) return { thinkingConfig: { thinkingLevel: 'low' } };
  if (v >= 2.5 && /flash/.test(model)) return { thinkingConfig: { thinkingBudget: 0 } };
  return {};
}

const TOOLSETS = { full: [{ url_context: {} }, { google_search: {} }], url: [{ url_context: {} }], none: null };
const RETRYABLE = ['network', 'timeout', 500, 502, 503, 504];

async function logAttempt(o){
  const l = await RBDB.kvGet('errLog', []);
  l.unshift({ t: new Date().toLocaleString(), ...o });
  await RBDB.kvSet('errLog', l.slice(0, 40));
}
async function logText(n = 40){
  const l = await RBDB.kvGet('errLog', []);
  return l.slice(0, n).map(x => `${x.t} | ${x.job} | ${x.model} | tools:${x.tools} | ${x.status} | ${x.secs}s${x.detail ? ' | ' + x.detail : ''}`).join('\n') || 'No attempts logged yet.';
}

async function callOnce(model, body, key, ms){
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), ms);
  const t0 = Date.now();
  try {
    const r = await fetch(`${API}/models/${model}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: ctl.signal
    });
    let detail = '', json = null;
    if (r.ok){ json = await r.json(); } else { try { detail = (await r.json()).error?.message || ''; } catch {} }
    return { status: r.ok ? 200 : r.status, json, detail, secs: Math.round((Date.now() - t0) / 1000) };
  } catch (e){
    // "Failed to fetch": the connection dropped or never connected
    return { status: e.name === 'AbortError' ? 'timeout' : 'network', detail: String(e.message || e), secs: Math.round((Date.now() - t0) / 1000) };
  } finally { clearTimeout(to); }
}

async function gemini(parts, { tools = false, temperature = 0.3, onStatus = null, timeoutMs = 60000, label = 'ai', lowRes = false, maxModels = 6, json = false } = {}){
  const { key } = await getSettings();
  if (!key) throw new Error('NO_KEY');
  const models = (await modelList(key)).slice(0, maxModels);
  // Google Search grounding isn't on the free tier for newer models, so lighter tool sets come next
  const toolOrder = tools ? ['full', 'url', 'none'] : ['none'];
  let attempts = [];
  for (const m of models) for (const t of toolOrder) attempts.push([m, t]);
  // Try whatever worked last time for this kind of job first (saves time and quota)
  const good = (await RBDB.kvGet('goodCombo', {}))[label];
  if (good) attempts.sort((a, b) => ((b[0] === good.m && b[1] === good.t) - (a[0] === good.m && a[1] === good.t)));
  const seen = new Set(); let last = null; let netStreak = 0;
  for (const [m, t] of attempts){
    const body = { contents: [{ role: 'user', parts }], generationConfig: { temperature, ...speedConfig(m) } };
    if (lowRes) body.generationConfig.mediaResolution = 'MEDIA_RESOLUTION_LOW'; // ~3x less work for video
    if (json && !TOOLSETS[t]) body.generationConfig.responseMimeType = 'application/json';
    if (TOOLSETS[t]) body.tools = TOOLSETS[t];
    let res, simplified = false;
    for (let tryNo = 0; tryNo < 2; tryNo++){
      res = await callOnce(m, body, key, timeoutMs);
      await logAttempt({ job: label, model: m, tools: t, status: res.status, secs: res.secs, detail: (res.detail || '').slice(0, 140) });
      // A model that rejects one of the speed options: drop the extras and retry once, plain
      if (res.status === 400 && !simplified && !/API key/i.test(res.detail)){
        simplified = true; body.generationConfig = { temperature }; tryNo--; continue;
      }
      if (!RETRYABLE.includes(res.status) || res.status === 'timeout' || tryNo === 1) break;
      onStatus && onStatus(res.status === 'network' ? 'Connection hiccup, retrying…' : "Google's AI is busy, retrying…");
      await new Promise(ok => setTimeout(ok, 2500));
    }
    last = res; seen.add(res.status);
    netStreak = res.status === 'network' ? netStreak + 1 : 0;
    if (res.status === 200){
      const text = (res.json?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
      if (text){
        const gc = await RBDB.kvGet('goodCombo', {}); gc[label] = { m, t }; await RBDB.kvSet('goodCombo', gc);
        await RBDB.kvSet('autoModel', m);
        return text;
      }
      await logAttempt({ job: label, model: m, tools: t, status: 'empty', secs: 0, detail: res.json?.candidates?.[0]?.finishReason || 'no text' });
      continue;
    }
    if ((res.status === 400 || res.status === 403) && /API key/i.test(res.detail)) throw new Error('Your Gemini key looks wrong. Check it in Settings ⚙️.');
    if (netStreak >= 3) break; // the connection itself is down; stop instead of spinning
    onStatus && onStatus('Trying a backup AI model…');
  }
  if ([...seen].every(x => x === 'network' || x === 'timeout'))
    throw new Error("Couldn't reach Google's AI. Check your Wi-Fi or signal. It will retry automatically when you're back online.");
  if (seen.has(503) || seen.has(500) || seen.has('timeout') || seen.has('network'))
    throw new Error("Google's free AI is overloaded or slow right now (not your fault, and not your limit). Tap Retry in a few minutes.");
  if (seen.has(429)) throw new Error('The free AI limit is used up for today. It resets at 2 AM Central.');
  throw new Error(`The AI couldn't do this one (${last?.status}: ${(last?.detail || '').slice(0, 120)}).`);
}

function parseJSON(text){
  const t = text.replace(/```json|```/gi, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('Could not read the recipe the AI sent back. Tap Retry.');
  return JSON.parse(t.slice(a, b + 1));
}

const RECIPE_SHAPE = `Return ONLY one JSON object, no other text, in exactly this shape:
{
 "title": "dish name",
 "description": "1-2 sentence appetizing summary",
 "creator": "creator/channel name if known, else empty",
 "cuisine": "e.g. Southern, Mexican",
 "servings": 4,
 "prep_minutes": 15,
 "cook_minutes": 30,
 "image_url": "a direct https link to a photo of THIS dish (the recipe page's main image) if you found one, else empty",
 "ingredients": [ {"qty": 1.5, "unit": "cup", "item": "all-purpose flour", "note": "sifted", "group": "Batter"} ],
 "steps": [ {"text": "clear, single action step written for someone cooking along", "minutes": 10} ],
 "tips": ["practical tips from the video or that make it turn out better"],
 "confidence": "high | medium | low",
 "confidence_note": "one sentence: where the recipe came from and anything that was estimated"
}
Rules: qty must be a number (use decimals, e.g. 0.25) or null for 'to taste'. "group" is optional (use for sauce/marinade etc). "minutes" on a step is only for waiting/cooking time, else null. Break long steps into short ones. Use US measurements.`;

async function ytInfo(url){
  try { const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`); if (r.ok) return await r.json(); } catch {}
  return null;
}
function textPrompt(url, plat, caption){
  return `I saved a recipe ${url ? `from ${plat}: ${url}` : 'as text'}.
${caption ? `Text/caption I copied from the post:\n"""${caption}"""\n` : ''}
Your job: produce the full recipe so I can recreate this exact dish.
1. ${url ? 'Read the link with URL context if you can. Social sites often hide content behind logins; use whatever title, caption, or description you can read.' : 'Use the text above.'}
2. If the ingredients/steps are incomplete, use Google Search if available (creator name + dish name) to find this creator's written recipe or the closest well-reviewed version of the same dish, and fill the gaps.
3. Never invent a different dish. If you had to rely on a similar recipe or your own knowledge, say so in confidence_note and set confidence to "medium" or "low".

${RECIPE_SHAPE}`;
}

async function importRecipe({ url, caption, onStatus }){
  const plat = platformOf(url);
  let raw;
  if (plat === 'YouTube' && youtubeId(url)){
    const info = await ytInfo(url);
    const extra = [info ? `Video title: "${info.title}" by ${info.author_name}` : '', caption].filter(Boolean).join('\n');
    try {
      onStatus && onStatus('Watching the video…');
      raw = await gemini([
        { file_data: { file_uri: `https://www.youtube.com/watch?v=${youtubeId(url)}` } },
        { text: `Watch this cooking video (audio and visuals) and write out the full recipe so I can recreate it exactly. Estimate amounts you can see but aren't said.${extra ? `\n${extra}` : ''}\n\n${RECIPE_SHAPE}` }
      ], { onStatus, timeoutMs: 90000, label: 'youtube-video', lowRes: true, maxModels: 2, json: true });
    } catch (e){
      if (/key looks wrong|NO_KEY/.test(e.message)) throw e;
      // Plan B: build it from the video's title/description/page instead of watching it
      onStatus && onStatus('Building it from the video page instead…');
      raw = await gemini([{ text: textPrompt(url, plat, extra) }], { tools: true, onStatus, label: 'youtube-text', timeoutMs: 45000, json: true });
    }
  } else {
    onStatus && onStatus('Reading the post…');
    raw = await gemini([{ text: textPrompt(url, plat, caption) }], { tools: true, onStatus, label: 'post-' + plat.toLowerCase(), timeoutMs: 45000, json: true });
  }
  const d = parseJSON(raw);
  const yt = youtubeId(url);
  return {
    id: rbUid(), created: Date.now(), source_url: url || '', platform: plat, caption: caption || '',
    title: d.title || 'Untitled recipe', description: d.description || '', creator: d.creator || '',
    cuisine: d.cuisine || '', servings: Number(d.servings) || 4,
    prep_minutes: Number(d.prep_minutes) || 0, cook_minutes: Number(d.cook_minutes) || 0,
    image: yt ? `https://i.ytimg.com/vi/${yt}/hqdefault.jpg` : (d.image_url || ''),
    ingredients: (d.ingredients || []).map(i => ({ qty: (i.qty === '' || i.qty == null || isNaN(+i.qty)) ? null : +i.qty, unit: i.unit || '', item: i.item || '', note: i.note || '', group: i.group || '' })),
    steps: (d.steps || []).map(s => typeof s === 'string' ? { text: s, minutes: null } : { text: s.text || '', minutes: s.minutes ? +s.minutes : null }),
    tips: d.tips || [], confidence: String(d.confidence || 'medium').toLowerCase(), confidence_note: d.confidence_note || '',
    better: ''
  };
}

async function makeItBetter(r){
  const txt = `Here is a recipe I'm about to cook:\n${JSON.stringify({ title: r.title, servings: r.servings, ingredients: r.ingredients, steps: r.steps.map(s => s.text) })}\n
Give me practical ways to make it better, in plain text (no markdown symbols like ** or #). Use these short sections with a blank line between:
FLAVOR BOOSTS: 3 bullets starting with "• "
TECHNIQUE: 2-3 bullets (common mistakes to avoid, doneness cues)
SWAPS: 2-3 bullets (healthier or pantry substitutions)
SERVING SIZE: a realistic portion per person, and what to serve it with.
Keep each bullet to one sentence.`;
  return (await gemini([{ text: txt }], { temperature: 0.6, label: 'better' })).replace(/\*\*/g, '').trim();
}

/* ---------- Background job queue ----------
   A share creates a job. The service worker works through the queue even after
   the app is closed, then shows a "recipe ready" notification. */
const STALE_MS = 6 * 60 * 1000; // a "working" job older than this was interrupted

async function addJob({ url, caption }){
  const job = { id: rbUid(), url: url || '', caption: caption || '', platform: platformOf(url), status: 'queued', created: Date.now(), tries: 0, msg: 'Waiting to start…' };
  await RBDB.jobs.put(job);
  return job;
}

let _processing = null;
function processJobs(notifyFn){
  if (_processing) return _processing; // only one runner at a time per context
  _processing = (async () => {
    try {
      for (let guard = 0; guard < 20; guard++){
        const jobs = (await RBDB.jobs.all()).sort((a, b) => a.created - b.created);
        // recover jobs that were interrupted (worker killed, phone slept)
        for (const j of jobs) if (j.status === 'working' && Date.now() - (j.started || 0) > STALE_MS){ j.status = 'queued'; j.msg = 'Resuming…'; await RBDB.jobs.put(j); }
        const job = jobs.find(j => j.status === 'queued');
        if (!job) break;
        // claim it
        const fresh = await RBDB.jobs.get(job.id);
        if (!fresh || fresh.status !== 'queued') continue;
        fresh.status = 'working'; fresh.started = Date.now(); fresh.tries = (fresh.tries || 0) + 1; fresh.msg = 'Starting…';
        await RBDB.jobs.put(fresh);
        await broadcast({ type: 'jobs' });
        const setMsg = async t => { const j = await RBDB.jobs.get(fresh.id); if (j && j.status === 'working'){ j.msg = t; j.started = Date.now(); await RBDB.jobs.put(j); await broadcast({ type: 'jobs' }); } };
        try {
          const r = await importRecipe({ url: fresh.url, caption: fresh.caption, onStatus: setMsg });
          if (!r.ingredients.length || !r.steps.length) throw new Error('Couldn’t find a full recipe in that post. Tap Edit, paste the caption text, and retry.');
          await RBDB.recipes.put(r);
          await RBDB.jobs.del(fresh.id);
          await broadcast({ type: 'done', recipeId: r.id, title: r.title });
          notifyFn && await notifyFn(r);
        } catch (e){
          const j = await RBDB.jobs.get(fresh.id);
          if (j){
            const offline = /Couldn't reach Google/.test(e.message);
            j.status = offline && j.tries < 4 ? 'queued' : 'failed';
            j.msg = e.message === 'NO_KEY' ? 'Add your Gemini key in Settings ⚙️, then tap Retry.' : e.message;
            await RBDB.jobs.put(j);
            if (j.status === 'failed') notifyFn && await notifyFn(null, j);
            if (offline) break; // wait for the connection to come back
          }
          await broadcast({ type: 'jobs' });
        }
      }
    } finally { _processing = null; }
  })();
  return _processing;
}

// Tell every open copy of the app that something changed
async function broadcast(msg){
  try {
    if (typeof clients !== 'undefined' && clients.matchAll){
      const list = await clients.matchAll({ includeUncontrolled: true, type: 'window' });
      list.forEach(c => c.postMessage(msg));
    } else if (typeof window !== 'undefined'){
      window.dispatchEvent(new CustomEvent('rb-msg', { detail: msg }));
    }
  } catch {}
}
