// Lancé toutes les 5 minutes par GitHub Actions. Se connecte à Firebase avec un compte "worker" (aucune clé de service).
const { initializeApp } = require("firebase/app");
const { getAuth, signInWithEmailAndPassword } = require("firebase/auth");
const { getFirestore, collection, doc, getDocs, setDoc, updateDoc, deleteField, serverTimestamp } = require("firebase/firestore");
const webpush = require("web-push");

const P = process.env.FIREBASE_PROJECT_ID;
const app = initializeApp({ apiKey: process.env.FIREBASE_API_KEY, authDomain: `${P}.firebaseapp.com`, projectId: P });
webpush.setVapidDetails("mailto:" + process.env.VAPID_EMAIL, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
const MODELS = [process.env.GEMINI_MODEL || "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"];

function local(tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value])
  );
  const tomorrow = new Date(Date.UTC(+p.year, +p.month - 1, +p.day + 1)).toISOString().slice(0, 10);
  return { key: `${p.year}-${p.month}-${p.day}`, tomorrow, min: +p.hour * 60 + +p.minute, label: `${p.hour}:${p.minute}` };
}

async function callGemini(body, models = MODELS) {
  let lastErr;
  for (const model of models) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      const data = await r.json();
      return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    }
    const errText = await r.text();
    lastErr = Object.assign(new Error(`Gemini ${r.status} (${model}): ${errText.slice(0, 220)}`), { status: r.status });
    // Si le modèle n'existe pas ou est saturé, essaie le modèle suivant ; si l'outil google_search est bloqué, sort tout de suite.
    if (body.tools && (r.status === 429 || r.status === 403 || r.status === 400)) throw lastErr;
    if (r.status !== 404 && r.status !== 429) throw lastErr;
  }
  throw lastErr;
}

function parseJsonResult(text) {
  try {
    const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    return { verdict: j.verdict, tone: ["ok", "warn", "bad", "unk"].includes(j.tone) ? j.tone : "unk", summary: j.summary };
  } catch {
    return { verdict: "À vérifier", tone: "unk", summary: text.trim().slice(0, 600) || "Pas de réponse exploitable." };
  }
}

const decodeHtml = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");

async function fetchText(url, maxLen = 4000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 7000);
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; VeilleBot/1.0)" }, signal: ac.signal });
    if (!r.ok) return "";
    return (await r.text()).slice(0, maxLen * 4);
  } catch { return ""; }
  finally { clearTimeout(timer); }
}

async function searchDuckDuckGo(query) {
  const html = await fetchText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, 50000);
  if (!html) return [];
  const results = [];
  const blockRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of html.matchAll(blockRe)) {
    let url = decodeHtml(m[1]);
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]);
    const title = decodeHtml(m[2].replace(/<[^>]+>/g, "")).trim();
    const snippet = decodeHtml(m[3].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (title) results.push({ title, url, snippet });
    if (results.length >= 5) break;
  }
  return results;
}

async function searchGoogleNews(query) {
  const xml = await fetchText(`https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=fr&gl=CH&ceid=CH:fr`, 50000);
  if (!xml) return [];
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (name) => (m[1].match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`)) || [])[1] || "";
    const title = decodeHtml(tag("title").replace(/<!\[CDATA\[|\]\]>/g, "")).trim();
    const pubDate = tag("pubDate").trim();
    if (title) items.push({ title, pubDate });
    if (items.length >= 6) break;
  }
  return items;
}

async function fetchOpenMeteo(tz, loc) {
  if (!loc) return "";
  const raw = await fetchText(`https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}&daily=snowfall_sum,temperature_2m_max,temperature_2m_min,precipitation_sum&timezone=${encodeURIComponent(tz)}&forecast_days=3`, 10000);
  if (!raw) return "";
  try {
    const d = JSON.parse(raw).daily;
    return `Météo locale (${loc.lat}, ${loc.lon}) sur 3 jours : jours=${d.time.join(", ")}, neige_cm=${d.snowfall_sum.join(", ")}, tmax=${d.temperature_2m_max.join(", ")}, tmin=${d.temperature_2m_min.join(", ")}, precip_mm=${d.precipitation_sum.join(", ")}.`;
  } catch { return ""; }
}

// Recherche gratuite (sans outil payant Google Grounding) : planification -> DuckDuckGo + Google News + Open-Meteo -> synthèse Gemini.
async function freeWebResearch(topic, tz, loc, when) {
  let plan = { queries: [topic], newsQuery: topic, weather: /météo|meteo|neige|ski|pluie|température|temps/i.test(topic) };
  try {
    const planText = await callGemini({
      contents: [{ parts: [{ text: `Date : ${when}. Demande : « ${topic} ». Réponds UNIQUEMENT par un JSON : {"queries":["requête web courte 1","requête web courte 2"],"newsQuery":"requête actualité courte","weather":true|false}.` }] }],
    });
    const j = JSON.parse(planText.slice(planText.indexOf("{"), planText.lastIndexOf("}") + 1));
    if (Array.isArray(j.queries) && j.queries.length) plan = { queries: j.queries.slice(0, 2), newsQuery: j.newsQuery || j.queries[0], weather: !!j.weather };
  } catch (e) { console.log("    planification fallback :", e.message); }

  const [ddgLists, news, meteo] = await Promise.all([
    Promise.all(plan.queries.map(searchDuckDuckGo)),
    searchGoogleNews(plan.newsQuery),
    plan.weather ? fetchOpenMeteo(tz, loc) : Promise.resolve(""),
  ]);
  const ddg = ddgLists.flat().slice(0, 8);
  const topPages = await Promise.all(ddg.slice(0, 2).map(async (r) => {
    const html = await fetchText(r.url, 6000);
    const txt = decodeHtml(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 1800);
    return txt ? `[${r.title} (${r.url})]\n${txt}` : "";
  }));

  const context = [
    meteo,
    ddg.length ? "Résultats web :\n" + ddg.map((r) => `- ${r.title} (${r.url}) : ${r.snippet}`).join("\n") : "",
    news.length ? "Actualités récentes :\n" + news.map((n) => `- [${n.pubDate}] ${n.title}`).join("\n") : "",
    topPages.filter(Boolean).join("\n\n"),
  ].filter(Boolean).join("\n\n");

  const synthPrompt =
    `Date et heure locales : ${when} (${tz}).` + (loc ? ` Position approximative : ${loc.lat}, ${loc.lon}.` : "") +
    `\nDemande : « ${topic} »\nDonnées récupérées sur le web à l'instant :\n${context || "Aucune donnée web récupérée."}\n\n` +
    `Réponds UNIQUEMENT par un JSON : {"verdict":"2 à 4 mots","tone":"ok|warn|bad|unk","summary":"3 à 5 phrases en français, factuelles"}. ` +
    `Appuie-toi uniquement sur les données ci-dessus (vérifie bien les dates des articles). N’invente rien : si l’information manque ou est trop ancienne, dis-le et mets tone "unk".`;

  const text = await callGemini({ contents: [{ parts: [{ text: synthPrompt }] }] });
  return parseJsonResult(text);
}

// Gemini cherche lui-même sur le web (outil Google Search si disponible, sinon recherche web gratuite).
async function research(topic, tz, loc) {
  const when = new Date().toLocaleString("fr-FR", { timeZone: tz, dateStyle: "full", timeStyle: "short" });
  const prompt =
    `Date et heure locales : ${when} (${tz}).` + (loc ? ` Position approximative de la personne : ${loc.lat}, ${loc.lon}.` : "") +
    `\nDemande : « ${topic} »\nCherche sur le web les informations les plus récentes. Réponds UNIQUEMENT par un JSON : ` +
    `{"verdict":"2 à 4 mots","tone":"ok|warn|bad|unk","summary":"3 à 5 phrases en français, factuelles"}. ` +
    `N’invente rien : si tu ne trouves pas l’information, dis-le et mets tone "unk".`;
  try {
    const text = await callGemini({ contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }] });
    return parseJsonResult(text);
  } catch (e) {
    if (e.status === 429 || e.status === 403 || e.status === 400) {
      console.log(`    google_search indisponible (${e.status}), recherche web gratuite…`);
      return freeWebResearch(topic, tz, loc, when);
    }
    throw e;
  }
}

// Gemini choisit un nom court pour la veille (une seule fois, sans recherche web).
async function titleFor(topic) {
  const text = await callGemini({
    contents: [{ parts: [{ text: `Donne un titre très court (2 à 5 mots, en français, sans guillemets ni point final) à cette veille : « ${topic} ». Réponds uniquement par le titre.` }] }],
  });
  const t = text.trim().replace(/^["«\s]+|["»\s.]+$/g, "");
  return (t || String(topic)).slice(0, 60);
}

async function push(userRef, sub, res, name) {
  const body = (res.verdict ? res.verdict + " : " : "") + (res.summary || "").split(/(?<=[.!?])\s/)[0];
  try { await webpush.sendNotification(sub, JSON.stringify({ title: name || "Veille", body })); console.log("    notification envoyée."); }
  catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) await updateDoc(userRef, { pushSubscription: deleteField() });
    else console.error("push:", e.statusCode || "", e.message, e.body || "");
  }
}

(async () => {
  await signInWithEmailAndPassword(getAuth(app), process.env.WORKER_EMAIL, process.env.WORKER_PASSWORD);
  console.log("Connecté en tant que worker.");
  const db = getFirestore(app);
  const usersSnap = await getDocs(collection(db, "users"));
  console.log(`${usersSnap.size} compte(s) trouvé(s).`);
  for (const u of usersSnap.docs) {
    const user = u.data(), tz = user.timeZone || "Europe/Zurich";
    const tasksSnap = await getDocs(collection(u.ref, "tasks"));
    console.log(`Compte ${u.id.slice(0, 6)}… : fuseau ${tz}, ${tasksSnap.size} veille(s), notifications ${user.pushSubscription ? "activées" : "NON activées"}.`);
    for (const t of tasksSnap.docs) {
      const task = t.data();
      if (task.hour == null) { console.log("  veille sans heure, ignorée."); continue; }
      const title = task.title || String(task.topic || "Veille").slice(0, 45);
      const now = local(tz);
      let diff = task.hour * 60 + task.minute - now.min, key = now.key;
      if (diff < -30) { diff += 1440; key = now.tomorrow; }
      console.log(`  « ${String(task.topic).slice(0, 40)} » : ${task.hour}:${task.minute}, dans ${diff} min (il est ${now.label} chez toi), passe 1 faite : ${task.prepKey === key}, envoi fait : ${task.sentKey === key}.`);
      try {
        if (diff <= 130 && diff > 5 && task.prepKey !== key) {
          console.log("    -> passe 1 : résumé de secours.");
          const res = await research(task.topic, tz, user.location);
          await updateDoc(t.ref, { result: { ...res, at: now.label }, prepKey: key });
          await setDoc(doc(collection(t.ref, "summaries"), key), { ...res, at: now.label, createdAt: serverTimestamp() });
        } else if (diff <= 5 && task.sentKey !== key) {
          console.log("    -> passe 2 : notification immédiate, recherche ensuite.");
          const res = task.result || {
            verdict: "Veille déclenchée",
            tone: "unk",
            summary: "L’heure de ta veille est arrivée. Le résumé est en cours de mise à jour ; ouvre Veille pour le consulter.",
            at: now.label,
          };
          // Enregistre et envoie l'alerte avant la recherche, qui peut être lente ou échouer.
          await updateDoc(t.ref, { result: res, sentKey: key });
          await setDoc(doc(collection(t.ref, "summaries"), key), { ...res, createdAt: serverTimestamp() });
          if (user.pushSubscription) await push(u.ref, user.pushSubscription, res, title);
          else console.log("    (pas d’envoi : notifications non activées)");
          try {
            const fresh = { ...(await research(task.topic, tz, user.location)), at: now.label };
            await updateDoc(t.ref, { result: fresh });
            await setDoc(doc(collection(t.ref, "summaries"), key), { ...fresh, createdAt: serverTimestamp() }, { merge: true });
          } catch (e) {
            console.error("    mise à jour du résumé après notification échouée :", e.message);
          }
        } else console.log("    -> rien à faire maintenant.");
      } catch (e) { console.error("    erreur :", e.message); }
    }
  }
})().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
