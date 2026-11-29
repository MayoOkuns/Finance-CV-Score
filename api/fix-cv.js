// CV Pro "Fix my CV" endpoint.
//
// Design notes (read before editing):
//  * Returns BULLET-LEVEL fixes (original -> improved) plus a structured CV
//    object. The client renders the structured object into a clean, fixed
//    template (.docx). We never ask the model to produce a formatted
//    document — that is what made earlier rewrites look broken.
//  * Paid access is enforced HERE, server-side (cv_pro_purchases by email).
//    Unpaid callers can only request mode 'sample' (exactly one fix).
//  * The model never states peer statistics. Each fix carries an issue tag
//    from a fixed taxonomy; WE attach real numbers from the cv_issue_impact
//    view. If there isn't enough data, no stat is shown.
//  * Guardrails against fabrication: every `original` must exist in the CV,
//    and any number in an improved bullet must already appear in the CV/JD.

const rateLimitMap = new Map();
const RATE_LIMIT = 6;
const WINDOW_MS = 10 * 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, resetAt: now + WINDOW_MS };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + WINDOW_MS; }
  entry.count++;
  rateLimitMap.set(ip, entry);
  return entry.count > RATE_LIMIT;
}

export const ISSUE_TAGS = [
  'weak_summary', 'duties_not_outcomes', 'no_market_interest_evidence',
  'generic_not_tailored', 'no_quantified_achievements', 'missing_keywords',
  'weak_formatting', 'no_leadership_evidence', 'cv_too_long', 'no_interview_prep_signal'
];

// Minimum rows on each side before we are willing to show a peer statistic.
export const MIN_PEER_N = 15;

const industryLabels = {
  ib: 'Investment Banking', am: 'Asset Management', pe: 'Private Equity',
  hf: 'Hedge Funds', er: 'Equity Research', st: 'Sales & Trading',
  wm: 'Wealth Management', cf: 'Corporate Finance / FP&A',
  insurance: 'Insurance / Actuarial', risk: 'Risk & Compliance',
  retailbank: 'Retail / Commercial Banking', fintech: 'Fintech'
};

// ───────────────────────── helpers (exported for tests) ─────────────────────────

export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/^[\s•\-\*·▪●◦]+/, '')
    .replace(/[•·▪●◦]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Does `original` genuinely appear in the CV? Whitespace/bullet/quote tolerant.
export function originalExistsInCv(original, cvNorm) {
  const o = norm(original);
  if (o.length < 15) return false;
  if (cvNorm.includes(o)) return true;
  // CV text extracted from PDFs often has line breaks mid-bullet; compare on a
  // long prefix so a wrapped line doesn't cause a false rejection.
  const prefix = o.slice(0, Math.min(60, o.length));
  return prefix.length >= 25 && cvNorm.includes(prefix);
}

// Numbers appearing in `improved` that are NOT in the source CV/JD text
// (ignoring [bracketed placeholders]). These indicate invented facts.
// Matched as WHOLE numeric tokens, not substrings: "22%" must not pass just
// because the CV contains "2022".
export function numberTokens(text) {
  const set = new Set();
  (String(text || '').match(/\d+(?:[.,]\d+)*/g) || []).forEach(n => {
    set.add(n);
    set.add(n.replace(/,/g, ''));
  });
  return set;
}

export function inventedNumbers(improved, sourceNorm) {
  const withoutPlaceholders = String(improved || '').replace(/\[[^\]]*\]/g, ' ');
  const nums = withoutPlaceholders.match(/\d+(?:[.,]\d+)*/g) || [];
  const known = numberTokens(sourceNorm);
  return nums.filter(n => !known.has(n) && !known.has(n.replace(/,/g, '')));
}

// includeContact=false is used for the invented-number check: phone numbers
// are often re-spaced ("07700 900123" vs "07700900123") and would trigger
// false alarms; contact details aren't where fabrication risk lives.
function collectStrings(cv, includeContact = true) {
  const out = [];
  if (!cv) return out;
  out.push(cv.name || '');
  if (includeContact) (cv.contact || []).forEach(c => out.push(c));
  (cv.sections || []).forEach(sec => {
    out.push(sec.title || '');
    (sec.entries || []).forEach(e => {
      out.push(e.title || '', e.right || '', e.subtitle || '', e.subright || '');
      (e.bullets || []).forEach(b => out.push(b));
    });
    (sec.lines || []).forEach(l => out.push(l));
  });
  return out.filter(Boolean);
}

// Sanitise the model's structured CV into a strict, bounded shape.
export function sanitiseCv(cv) {
  const str = (v, max = 400) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  if (!cv || typeof cv !== 'object') return null;
  const out = {
    name: str(cv.name, 80),
    contact: (Array.isArray(cv.contact) ? cv.contact : []).map(c => str(c, 120)).filter(Boolean).slice(0, 6),
    sections: []
  };
  (Array.isArray(cv.sections) ? cv.sections : []).slice(0, 10).forEach(sec => {
    const s = { title: str(sec.title, 60).toUpperCase(), entries: [], lines: [] };
    (Array.isArray(sec.entries) ? sec.entries : []).slice(0, 14).forEach(e => {
      s.entries.push({
        title: str(e.title, 140),
        right: str(e.right, 40),
        subtitle: str(e.subtitle, 160),
        subright: str(e.subright, 40),
        bullets: (Array.isArray(e.bullets) ? e.bullets : []).map(b => str(b, 320)).filter(Boolean).slice(0, 8)
      });
    });
    (Array.isArray(sec.lines) ? sec.lines : []).slice(0, 8).forEach(l => { const t = str(l, 320); if (t) s.lines.push(t); });
    if (s.title && (s.entries.length || s.lines.length)) out.sections.push(s);
  });
  if (!out.name || out.sections.length === 0) return null;
  return out;
}

// Share of the original CV's distinctive words that survive into the rebuilt
// CV. Guards against the model silently dropping roles or sections.
export function contentCoverage(cvTextRaw, cvObj) {
  const words = t => new Set((norm(t).match(/[a-z]{4,}/g) || []));
  const orig = words(cvTextRaw);
  if (orig.size === 0) return 1;
  const rebuilt = words(collectStrings(cvObj).join(' '));
  let hit = 0;
  orig.forEach(w => { if (rebuilt.has(w)) hit++; });
  return hit / orig.size;
}

// A peer comparison is only ever SHOWN when the data genuinely supports the
// claim "CVs without this issue score higher":
//   • the gap must favour the claim by at least MIN_PEER_DELTA points, and
//   • it must be statistically distinguishable from noise (z >= MIN_PEER_Z,
//     roughly 95% confidence, from the per-group standard deviations).
// If the view has no standard deviations (older SQL) we demand a bigger gap.
// Otherwise (flat, negative or noisy) only the prevalence is shown — never a
// comparison that contradicts or merely wobbles around the claim.
export const MIN_PEER_DELTA = 2;
export const MIN_PEER_Z = 2;
const r1 = x => Math.round(x * 10) / 10;

export function peerComparison(row) {
  const w = Number(row.avg_with), wo = Number(row.avg_without);
  if (row.avg_with == null || row.avg_without == null || !isFinite(w) || !isFinite(wo)) return null;
  // Round FIRST, then subtract, so the three printed numbers always agree.
  const avgWith = r1(w), avgWithout = r1(wo), delta = r1(avgWithout - avgWith);
  if (!(delta >= MIN_PEER_DELTA)) return null;
  const nW = Number(row.n_with), nWo = Number(row.n_without);
  if (row.sd_with != null && row.sd_without != null && isFinite(Number(row.sd_with)) && isFinite(Number(row.sd_without))) {
    const se = Math.sqrt(Number(row.sd_with) ** 2 / nW + Number(row.sd_without) ** 2 / nWo);
    if (se > 0 && delta / se < MIN_PEER_Z) return null;
  } else if (delta < 3) {
    return null;
  }
  return { avgWith, avgWithout, delta };
}

export function attachPeerStats(fixes, statRows, industry) {
  // statRows: [{industry, tag, n_with, n_without, avg_with, avg_without, sd_with, sd_without, pct_with}]
  const byKey = {};
  (statRows || []).forEach(r => { byKey[`${r.industry}|${r.tag}`] = r; });
  fixes.forEach(f => {
    f.peer = null;
    if (!f.issueTag) return;
    const rows = [byKey[`${industry}|${f.issueTag}`], byKey[`all|${f.issueTag}`]]
      .filter(r => r && r.n_with >= MIN_PEER_N && r.n_without >= MIN_PEER_N);
    if (!rows.length) return;
    // Prefer the sector row; use the all-sector row if only it supports a comparison.
    let pick = rows[0], compare = peerComparison(rows[0]);
    if (!compare && rows[1]) { const c2 = peerComparison(rows[1]); if (c2) { pick = rows[1]; compare = c2; } }
    f.peer = {
      scope: pick.industry === 'all' ? 'all' : 'industry',
      prevalencePct: Math.round(Number(pick.pct_with)),
      n: Number(pick.n_with) + Number(pick.n_without),
      compare
    };
  });
  // Biggest SUPPORTED gap first, then prevalence-only, then no-stat. Stable otherwise.
  fixes.sort((a, b) => ((b.peer?.compare?.delta ?? -99) - (a.peer?.compare?.delta ?? -99)));
  return fixes;
}

// Same bullet? Tolerant of the bullet symbol, whitespace, quotes and
// wrapped lines: compares the first ~60 normalised characters.
export function sameBullet(a, b) {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const k = Math.min(60, na.length, nb.length);
  return k >= 20 && na.slice(0, k) === nb.slice(0, k);
}

// Verifies a Supabase access token (Authorization: Bearer <jwt>) by asking
// Supabase Auth who it belongs to, and only accepts CONFIRMED emails. The
// email returned is therefore the signed-in person's, not whatever a client
// claims in a request body.
async function verifiedEmailFromToken(req, supabaseUrl) {
  const m = String(req.headers?.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return { present: false, valid: false };
  const apikey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_KEY;
  try {
    const r = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey, Authorization: `Bearer ${m[1]}` }
    });
    if (!r.ok) return { present: true, valid: false };
    const u = await r.json();
    const email = String(u?.email || '').trim().toLowerCase();
    const confirmed = !!(u?.email_confirmed_at || u?.confirmed_at);
    if (!email || !confirmed) return { present: true, valid: false };
    return { present: true, valid: true, email };
  } catch (e) {
    console.error('token verification failed:', e.message);
    return { present: true, valid: false };
  }
}

// ───────────────────────── handler ─────────────────────────

export default async function handler(req, res) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket?.remoteAddress || 'unknown';
  const origin = req.headers.origin || '';
  const allowed = ['https://financecareervault.com', 'https://www.financecareervault.com'];
  res.setHeader('Access-Control-Allow-Origin', allowed.includes(origin) ? origin : '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please wait a few minutes before trying again.' });
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const { cvText, industry, jobRole, jdText, issueTags, missingKeywords } = body || {};
  const mode = body?.mode === 'full' ? 'full' : 'sample';
  let email = String(body?.email || '').trim().toLowerCase();

  if (!cvText || typeof cvText !== 'string' || cvText.length < 50) {
    return res.status(400).json({ error: 'CV text is required' });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!apiKey || !supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'API not configured' });
  }
  const sbHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };

  // ── Identity. A signed-in token is verified server-side and its CONFIRMED
  // email wins over anything in the body. Set FIX_REQUIRE_SIGNIN=1 in Vercel
  // to make the full fix require sign-in (closes the "type a buyer's email"
  // gap); left off by default so a customer who has only just paid, and has
  // not signed in yet, isn't locked out.
  let verified = false;
  const who = await verifiedEmailFromToken(req, supabaseUrl);
  if (who.present) {
    if (!who.valid) return res.status(401).json({ error: 'invalid_session', message: 'Please sign in again.' });
    email = who.email; verified = true;
  }
  if (mode === 'full' && !verified && process.env.FIX_REQUIRE_SIGNIN === '1') {
    return res.status(401).json({ error: 'signin_required', message: 'Please sign in to use CV Pro.' });
  }

  // ── Server-side entitlement check (never trust the client's proUnlocked flag)
  let paid = false;
  if (email) {
    try {
      const r = await fetch(
        `${supabaseUrl}/rest/v1/cv_pro_purchases?email=eq.${encodeURIComponent(email)}&select=id&limit=1`,
        { headers: sbHeaders }
      );
      if (r.ok) { const rows = await r.json(); paid = Array.isArray(rows) && rows.length > 0; }
    } catch (e) { console.error('fix-cv entitlement check failed:', e.message); }
  }
  if (mode === 'full' && !paid) {
    return res.status(402).json({ error: 'cv_pro_required', message: 'The full fix is part of CV Pro.' });
  }

  // ── Shared daily cost circuit-breaker (same counter as /api/analyse)
  try {
    const DAILY_CAP = parseInt(process.env.DAILY_ANALYSIS_CAP || '500', 10);
    const anon = process.env.SUPABASE_ANON_KEY;
    if (anon) {
      const rpc = await fetch(`${supabaseUrl}/rest/v1/rpc/increment_daily_analysis`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: anon, Authorization: `Bearer ${anon}` },
        body: '{}'
      });
      if (rpc.ok) {
        const n = await rpc.json();
        if (typeof n === 'number' && n > DAILY_CAP) {
          return res.status(429).json({ error: "We've hit today's usage limit. Please try again tomorrow.", capReached: true });
        }
      }
    }
  } catch (e) { console.warn('fix-cv cap check failed (failing open):', e.message); }

  // ── Per-buyer daily fix limit (full mode only). Taken atomically in the DB
  // (fix_usage_take, see fix-usage-migration.sql) BEFORE any AI spend and
  // handed back if the attempt fails, so an error never costs the customer a
  // fix. Fails open if the function isn't installed yet.
  const FIX_LIMIT = Math.max(1, parseInt(process.env.FIX_DAILY_LIMIT || '10', 10) || 10);
  let slotTaken = false;
  if (mode === 'full') {
    try {
      const r = await fetch(`${supabaseUrl}/rest/v1/rpc/fix_usage_take`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sbHeaders },
        body: JSON.stringify({ p_email: email, p_limit: FIX_LIMIT })
      });
      if (r.ok) {
        const rows = await r.json();
        const row = Array.isArray(rows) ? rows[0] : rows;
        if (row && row.ok === false) {
          return res.status(429).json({ error: 'daily_fix_limit', limit: FIX_LIMIT, message: `You've used today's ${FIX_LIMIT} CV fixes. The allowance resets at midnight UK time.` });
        }
        if (row && row.ok === true) slotTaken = true;
      } else {
        console.warn('fix-cv daily limit unavailable (failing open):', r.status);
      }
    } catch (e) { console.warn('fix-cv daily limit check failed (failing open):', e.message); }
  }
  async function releaseSlot() {
    if (!slotTaken) return;
    slotTaken = false;
    try {
      await fetch(`${supabaseUrl}/rest/v1/rpc/fix_usage_release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sbHeaders },
        body: JSON.stringify({ p_email: email })
      });
    } catch (e) { console.warn('fix-cv slot release failed:', e.message); }
  }

  // ── Real peer data (never produced by the model)
  const indKey = industryLabels[industry] ? industry : 'all';
  let statRows = [];
  try {
    const r = await fetch(
      `${supabaseUrl}/rest/v1/cv_issue_impact?industry=in.(${encodeURIComponent(indKey)},all)&select=industry,tag,n_with,n_without,avg_with,avg_without,pct_with`,
      { headers: sbHeaders }
    );
    if (r.ok) statRows = await r.json();
  } catch (e) { console.warn('fix-cv peer stats unavailable:', e.message); }

  const indLabel = industryLabels[industry] || 'Finance';
  const cv = cvText.substring(0, 12000);
  const jd = jdText && String(jdText).length > 50 ? String(jdText).substring(0, 1500) : '';
  const hintTags = (Array.isArray(issueTags) ? issueTags : []).filter(t => ISSUE_TAGS.includes(t));
  const hintKw = (Array.isArray(missingKeywords) ? missingKeywords : []).slice(0, 10).map(k => String(k).slice(0, 40));

  const fixCount = mode === 'full' ? '6 to 10' : 'exactly 1';

  const fixPrompt = `You are an expert ${indLabel} CV editor. Improve this candidate's CV bullets so they are stronger for ${indLabel} applications.
${jobRole ? `Target role: ${jobRole}.` : ''}${jd ? `\n\nJob description (for tailoring only):\n${jd}` : ''}

CV TEXT:
${cv}

Known issues (hints, may be incomplete): ${hintTags.join(', ') || 'none supplied'}
Keywords the CV may be missing: ${hintKw.join(', ') || 'none supplied'}

Return ONLY valid JSON (no markdown, no backticks):
{
  "fixes": [  // ${fixCount} fixes, ordered most impactful first
    {
      "where": <role/organisation the bullet belongs to>,
      "original": <the bullet copied VERBATIM from the CV>,
      "improved": <your rewrite>,
      "issueTag": <ONE of: ${ISSUE_TAGS.join(', ')}>,
      "why": <one short sentence on what changed and why it reads stronger to a ${indLabel} recruiter>,
      "placeholders": [<for each [square-bracket placeholder] in "improved", what the candidate should fill in>]
    }
  ]${mode === 'full' ? `,
  "summary": <{"original": <verbatim profile/summary text from the CV>, "improved": <rewritten summary, max 55 words>} or null if the CV has no summary/profile>` : ''}
}

NON-NEGOTIABLE RULES:
1. NEVER invent facts: no new employers, titles, dates, tools, qualifications, results or numbers. Only restructure and sharpen what the CV already says.
2. Where a bullet would be stronger with a metric the CV does not contain, insert a clearly marked placeholder such as [X%] or [£Xm] and list what to fill in under "placeholders". Do not guess numbers.
3. Every number in "improved" must already appear in the CV${jd ? ' or job description' : ''}, or be inside [square brackets].
4. Start each bullet with a strong past-tense verb (present tense for a current role). Lead with the outcome where one exists. Max 28 words per bullet. British English.
5. Add job-description or missing keywords ONLY where the CV already evidences that skill. Never claim a tool or skill the CV does not show.
6. Pick fixes where the improvement is largest: duties-not-outcomes bullets, missing quantification, weak verbs, generic wording.`;

  // Structure extraction runs in PARALLEL (so total latency ~ one call) and is
  // deliberately independent of the rewrites: it copies the CV faithfully into
  // a fixed shape. We then apply the validated fixes to it in code.
  const structPrompt = `Convert this CV into structured JSON. Copy the content FAITHFULLY: do not rewrite, improve, summarise, reorder, drop or add anything.

CV TEXT:
${cv}

Return ONLY valid JSON (no markdown, no backticks):
{
  "name": <candidate name exactly as written>,
  "contact": [<each contact item exactly as written: email, phone, LinkedIn, location>],
  "sections": [
    {
      "title": <section heading as written, e.g. "EDUCATION">,
      "entries": [
        {"title": <organisation or institution>, "right": <location shown on that line, or "">,
         "subtitle": <role or degree>, "subright": <dates, or "">,
         "bullets": [<each bullet, verbatim, without the bullet symbol>]}
      ],
      "lines": [<plain lines for sections that are not entries, e.g. "Technical: Excel, Bloomberg">]
    }
  ]
}
Include EVERY section, role, degree, activity and bullet. If dates sit on the same line as the organisation, put them in "right".`;

  async function callClaude(prompt, maxTokens, label) {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: maxTokens, // thinking tokens count against this
        // no `temperature`: deprecated for claude-sonnet-5 (the API returns a 400)
        messages: [{ role: 'user', content: prompt }]
      })
    });
    const data = await response.json();
    if (data.error) throw new Error(`${data.error.type}: ${data.error.message}`);
    // Real token usage per call, so costs are measured rather than estimated.
    if (data.usage) {
      const inT = data.usage.input_tokens || 0, outT = data.usage.output_tokens || 0;
      console.log('usage ' + JSON.stringify({ endpoint: 'fix-cv', call: label, mode, in: inT, out: outT, usd: +(inT * 2e-6 + outT * 1e-5).toFixed(4) }));
    }
    const raw = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw new Error(`no JSON (stop_reason ${data.stop_reason}; blocks ${(data.content || []).map(b => b.type).join(',') || 'none'})`);
    try { return JSON.parse(m[0]); }
    catch (e) { throw new Error(`JSON parse failed (stop_reason ${data.stop_reason}): ${e.message}`); }
  }

  let parsed, structRaw = null;
  try {
    const jobs = [callClaude(fixPrompt, mode === 'full' ? 8000 : 6000, 'fixes')];
    if (mode === 'full') {
      // A structure failure must NOT sink the fixes — it only withholds the download.
      jobs.push(callClaude(structPrompt, 8000, 'structure').catch(e => { console.error('fix-cv structure call failed:', e.message); return null; }));
    }
    [parsed, structRaw] = await Promise.all(jobs);
  } catch (err) {
    console.error('fix-cv model error:', err.message);
    await releaseSlot();
    // Details stay in the server logs (Vercel → Logs), not in the response.
    return res.status(500).json({ error: 'Fix temporarily unavailable. Please try again.' });
  }

  // ── Validate: drop anything that isn't grounded in the real CV
  const cvNorm = norm(cv);
  const sourceNorm = norm(cv + ' ' + jd);
  const dropped = { notInCv: 0, inventedNumber: 0, unchanged: 0 };
  let fixes = [];
  (Array.isArray(parsed.fixes) ? parsed.fixes : []).forEach(f => {
    if (!f || typeof f.original !== 'string' || typeof f.improved !== 'string') return;
    if (!originalExistsInCv(f.original, cvNorm)) { dropped.notInCv++; return; }
    if (norm(f.improved) === norm(f.original)) { dropped.unchanged++; return; }
    if (inventedNumbers(f.improved, sourceNorm).length) { dropped.inventedNumber++; return; }
    fixes.push({
      where: String(f.where || '').slice(0, 140),
      original: f.original.trim().slice(0, 500),
      improved: f.improved.trim().slice(0, 500),
      issueTag: ISSUE_TAGS.includes(f.issueTag) ? f.issueTag : null,
      why: String(f.why || '').slice(0, 300),
      placeholders: (Array.isArray(f.placeholders) ? f.placeholders : []).map(p => String(p).slice(0, 80)).slice(0, 4)
    });
  });
  if (mode === 'sample') fixes = fixes.slice(0, 1);
  if (fixes.length === 0) {
    console.error('fix-cv: no valid fixes after validation', dropped);
    await releaseSlot();
    return res.status(500).json({ error: "We couldn't produce a reliable fix for this CV. Please try again." });
  }
  attachPeerStats(fixes, statRows, indKey);

  const out = { success: true, paid, verified, mode, fixes };

  if (mode === 'full') {
    // Summary rewrite (same grounding rules)
    const s = parsed.summary;
    if (s && typeof s.improved === 'string' && typeof s.original === 'string'
        && originalExistsInCv(s.original, cvNorm) && !inventedNumbers(s.improved, sourceNorm).length) {
      out.summary = { original: s.original.trim().slice(0, 700), improved: s.improved.trim().slice(0, 600) };
    }

    // Structured CV for the clean template. Offered only if it is safe:
    // faithful extraction (no invented numbers, no lost content), THEN the
    // validated fixes are applied to it in code.
    let cvObj = sanitiseCv(structRaw);
    let cvNote = null;
    if (!cvObj) {
      cvNote = 'unparseable';
    } else if (inventedNumbers(collectStrings(cvObj, false).join(' '), sourceNorm).length) {
      cvObj = null; cvNote = 'numbers_not_in_original';
    } else if (contentCoverage(cvText, cvObj) < 0.55) {
      cvObj = null; cvNote = 'content_missing';
    }
    let applied = 0;
    if (cvObj) {
      const patchSummary = out.summary;
      fixes.forEach(f => {
        let done = false;
        cvObj.sections.forEach(sec => (sec.entries || []).forEach(e => {
          e.bullets = e.bullets.map(b => {
            if (!done && sameBullet(b, f.original)) { done = true; return f.improved; }
            return b;
          });
        }));
        if (done) applied++;
      });
      if (patchSummary) {
        cvObj.sections.forEach(sec => {
          sec.lines = (sec.lines || []).map(l => sameBullet(l, patchSummary.original) ? patchSummary.improved : l);
        });
      }
    }
    out.cv = cvObj;
    out.cvNote = cvNote;
    out.fixesAppliedToCv = applied;
  }

  out.droppedCount = dropped.notInCv + dropped.inventedNumber + dropped.unchanged;
  return res.status(200).json(out);
}
