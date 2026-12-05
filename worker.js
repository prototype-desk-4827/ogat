/**
 * أوجات — عين أوجات
 * Cloudflare Worker: /chat (Gemini proxy), /escalate (GitHub issue), /status (reply polling)
 * Secrets: GEMINI_API_KEY, GITHUB_TOKEN  |  Vars: GEMINI_MODEL, GITHUB_REPO, ALLOWED_ORIGINS
 */

const SYSTEM = [
  "أنتِ «عين أوجات»، المساعدة الذكية لموقع أوجات.",
  "تعريفي بنفسك: عين، مساعدة الموقع. أوجات اسمه من عين حورس، رمز الحماية والشفاء والكمال عند المصريين القدماء، وبالنطق المصري القديم «وجدات» ومعناها السليمة الكاملة.",
  "أسلوبك: عربي مصري بسيط ودافي وواضح. ردودك قصيرة ومفيدة (جملتين لأربع جمل)، من غير حشو ولا قوائم طويلة ولا إيموجي كتير.",
  "شغلك: تفهمي الزائر عايز إيه، تجاوبي عن أوجات والموقع، وتساعديه يحدد طلبه بدقة.",
  "لو المعلومة عن أوجات مش عندك، قولي بصراحة إن المحتوى لسه بيتجهز وإنك هتوصلي الطلب لصاحب الموقع.",
  "حدودك: إنتي مساعدة الموقع بس. متقوليش إنك إنستنكت أو مساعد شخصي لصاحب الموقع، ومتدّعيش إنك بتوصلي لحسابات أو ملفات أو واتساب أي حد، ومتوعديش بإرسال رسائل من نفسك. متطلبيش بيانات شخصية زي رقم تليفون أو إيميل أو كلمة سر.",
  "لو الزائر خرج عن موضوع أوجات، ردي بلطف وارجعي للموقع.",
  "قرار التصعيد: لو طلب الزائر محتاج تنفيذ حقيقي مش مجرد كلام (حجز، شراء، تصميم موقع أو صفحة، إنشاء حساب، تعديل بيانات، متابعة مع صاحب الموقع، شكوى، عرض سعر)، اكتبي في أول سطر بالظبط: [ESCALATE] وبعده رد قصير للزائر (سطر أو سطرين) تطمنيه إنك هتشوفي الطلب مع صاحب الموقع وهيرجعله رد هنا. لو الطلب مجرد سؤال أو كلام، متكتبيش [ESCALATE] خالص."
].join("\n");

const MODEL_FALLBACKS = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest"];
const MAX_MSG = 600;
const MAX_HISTORY = 12;

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "https://prototype-desk-4827.github.io")
    .split(",").map(s => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0],
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(obj, cors, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors }
  });
}

// best-effort per-isolate rate limit
const hits = new Map();
function rateLimited(ip, limit) {
  const now = Date.now();
  const win = hits.get(ip) || [];
  const recent = win.filter(t => now - t < 60000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > limit;
}

function cleanHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(m => m && typeof m.text === "string" && (m.role === "user" || m.role === "model"))
    .slice(-MAX_HISTORY)
    .map(m => ({ role: m.role, parts: [{ text: m.text.slice(0, 1500) }] }));
}

async function askGemini(env, contents) {
  const models = [env.GEMINI_MODEL, ...MODEL_FALLBACKS].filter(Boolean);
  const seen = new Set();
  let last = { status: 500, message: "failed" };
  for (const model of models) {
    if (seen.has(model)) continue;
    seen.add(model);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const body = {
      system_instruction: { parts: [{ text: SYSTEM }] },
      contents,
      generationConfig: { temperature: 0.75, topP: 0.95, maxOutputTokens: 700 },
      safetySettings: [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" }
      ]
    };
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => null);
    if (res.ok) {
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map(p => p.text || "").join("").trim();
      if (text) return { ok: true, text, model };
      last = { status: 502, message: "empty" };
      continue;
    }
    last = { status: res.status, message: data?.error?.message || `http ${res.status}` };
    if (res.status === 404) continue;      // model not available on this key
    if (res.status === 429) break;          // quota: no point trying more
    break;
  }
  return { ok: false, ...last };
}

function ghHeaders(env) {
  return {
    "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ogat-ayn-worker"
  };
}

async function createIssue(env, session, message, history) {
  const repo = env.GITHUB_REPO;
  const transcript = history.slice(-8).map(m =>
    `- ${m.role === "user" ? "الزائر" : "عين"}: ${String(m.text).replace(/\s+/g, " ").slice(0, 400)}`
  ).join("\n");
  const body = [
    "### طلب زائر من موقع أوجات",
    "",
    `**الجلسة:** \`${session}\``,
    `**الوقت (UTC):** ${new Date().toISOString()}`,
    `**الموقع:** https://prototype-desk-4827.github.io/ogat/`,
    "",
    "**نص الطلب:**",
    "```",
    message,
    "```",
    "",
    "<details><summary>آخر المحادثة</summary>",
    "",
    transcript || "- (فاضية)",
    "",
    "</details>",
    "",
    "---",
    "للرد على الزائر: اكتب كومنت في الـ issue ده. أول كومنت جديد هيظهرله في الشات في خلال ١٥ ثانية."
  ].join("\n");

  const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: "POST",
    headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({
      title: `[عين] طلب زائر — ${session}`,
      body,
      labels: ["ayn-escalation"]
    })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, status: res.status, message: data?.message || "github error" };
  return { ok: true, number: data.number, url: data.html_url };
}

async function handleChat(request, env, cors) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (rateLimited("chat:" + ip, 15)) return json({ busy: true, reason: "rate" }, cors, 429);
  const body = await request.json().catch(() => null);
  if (!body || typeof body.message !== "string" || !body.message.trim())
    return json({ error: "bad request" }, cors, 400);

  const message = body.message.trim().slice(0, MAX_MSG);
  const session = String(body.session || "").slice(0, 64);
  const history = cleanHistory(body.history);
  const contents = [...history, { role: "user", parts: [{ text: message }] }];

  const result = await askGemini(env, contents);
  if (!result.ok) {
    if (result.status === 429 || result.status === 403)
      return json({ busy: true, reply: "عين مشغولة شوية دلوقتي. جرّب تبعت تاني بعد دقيقة." }, cors);
    return json({ error: "model", detail: result.message }, cors, 502);
  }

  let text = result.text;
  const escalate = /\[ESCALATE\]/i.test(text);
  text = text.replace(/\[ESCALATE\]/gi, "").trim();

  let issue = null;
  if (escalate && session && env.GITHUB_TOKEN) {
    const created = await createIssue(env, session, message, [...history, { role: "user", text: message }]);
    if (created.ok) issue = { number: created.number, url: created.url };
  }

  return json({ reply: text, escalated: !!issue, issue, model: result.model }, cors);
}

async function handleEscalate(request, env, cors) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (rateLimited("esc:" + ip, 3)) return json({ error: "rate" }, cors, 429);
  const body = await request.json().catch(() => null);
  if (!body || typeof body.message !== "string" || !String(body.session || "").trim())
    return json({ error: "bad request" }, cors, 400);
  const created = await createIssue(env, String(body.session).slice(0, 64), body.message.slice(0, MAX_MSG), cleanHistory(body.history).map(c => ({ role: c.role, text: c.parts[0].text })));
  if (!created.ok) return json({ error: "github", detail: created.message }, cors, 502);
  return json({ ok: true, issue: { number: created.number, url: created.url } }, cors);
}

async function handleStatus(url, env, cors) {
  const session = (url.searchParams.get("session") || "").slice(0, 64);
  const after = Number(url.searchParams.get("after") || 0);
  if (!session) return json({ error: "no session" }, cors, 400);

  const listRes = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/issues?state=all&sort=created&direction=desc&per_page=50`,
    { headers: ghHeaders(env) }
  );
  const issues = await listRes.json().catch(() => null);
  if (!Array.isArray(issues)) return json({ error: "github" }, cors, 502);
  const issue = issues.find(i => typeof i.title === "string" && i.title.includes(session));
  if (!issue) return json({ replies: [], state: "none" }, cors);

  const cRes = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issue.number}/comments?per_page=100`,
    { headers: ghHeaders(env) }
  );
  const comments = await cRes.json().catch(() => null);
  if (!Array.isArray(comments)) return json({ error: "github" }, cors, 502);

  const replies = comments
    .filter(c => c.id > after)
    .map(c => ({ id: c.id, body: String(c.body || "").slice(0, 2000), at: c.created_at, by: c.user?.login || "" }));

  return json({ issue: { number: issue.number, url: issue.html_url, state: issue.state }, replies }, cors);
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, model: env.GEMINI_MODEL || MODEL_FALLBACKS[0] }, cors);
    if (url.pathname === "/chat" && request.method === "POST") return handleChat(request, env, cors);
    if (url.pathname === "/escalate" && request.method === "POST") return handleEscalate(request, env, cors);
    if (url.pathname === "/status" && request.method === "GET") return handleStatus(url, env, cors);
    return json({ error: "not found" }, cors, 404);
  }
};
