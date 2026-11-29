// Simple in-memory rate limiter — 10 requests per IP per 10 minutes
const rateLimitMap = new Map();
const RATE_LIMIT = 10;
const WINDOW_MS = 10 * 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, resetAt: now + WINDOW_MS };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + WINDOW_MS;
  }
  entry.count++;
  rateLimitMap.set(ip, entry);
  return entry.count > RATE_LIMIT;
}

export default async function handler(req, res) {
  // Rate limiting
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please wait a few minutes before trying again.' });
  }

  // CORS
  const origin = req.headers.origin || '';
  const allowed = ['https://financecareervault.com','https://www.financecareervault.com'];
  res.setHeader('Access-Control-Allow-Origin', allowed.includes(origin) ? origin : '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { cvText, industry, jobRole, jdText } = req.body;

  if (!cvText || cvText.length < 50) {
    return res.status(400).json({ error: 'CV text is required' });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'API not configured' });
  }

  // ── GLOBAL DAILY CAP (circuit breaker against runaway AI cost) ──
  // Worst-case exposure at 500/day ≈ £10/day. Adjust DAILY_CAP as traffic grows.
  const DAILY_CAP = parseInt(process.env.DAILY_ANALYSIS_CAP || '500', 10);
  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
    if (supabaseUrl && supabaseAnonKey) {
      const rpcRes = await fetch(`${supabaseUrl}/rest/v1/rpc/increment_daily_analysis`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': supabaseAnonKey,
          'Authorization': `Bearer ${supabaseAnonKey}`
        },
        body: JSON.stringify({})
      });
      if (rpcRes.ok) {
        const todayCount = await rpcRes.json();
        if (typeof todayCount === 'number' && todayCount > DAILY_CAP) {
          return res.status(429).json({
            error: "We've hit today's free analysis limit. Please try again tomorrow — or unlock Pro for instant access.",
            capReached: true
          });
        }
      }
      // If the counter call fails, fail OPEN (allow the analysis) — the per-IP
      // limiter still applies, so we don't block real users over a counter hiccup.
    }
  } catch (capErr) {
    console.warn('Daily cap check failed (non-fatal, failing open):', capErr.message);
  }


  const industryLabels = {
    ib:'Investment Banking', am:'Asset Management', pe:'Private Equity',
    hf:'Hedge Funds', er:'Equity Research', st:'Sales & Trading',
    wm:'Wealth Management', cf:'Corporate Finance / FP&A',
    insurance:'Insurance / Actuarial', risk:'Risk & Compliance',
    retailbank:'Retail / Commercial Banking', fintech:'Fintech'
  };

  const industryGuidance = {
    ib: 'IB CVs must be exactly 1 page. Recruiters expect deal/pitch experience, DCF/LBO modelling, and technical rigour. Quantify everything.',
    am: 'AM CVs should show investment process understanding, stock pitch experience, and tools (Bloomberg, FactSet). CFA progress is a strong signal.',
    pe: 'PE CVs need prior IB/consulting experience, LBO modelling, deal exposure, and specific workstream contributions. Quantify deal sizes and returns.',
    hf: 'HF CVs reward differentiated thinking, specific strategy exposure, quantitative skills, and evidence of independent investment analysis.',
    er: 'ER CVs need sector specialism, modelling skills, and evidence of written analysis. CFA is highly valued.',
    st: 'S&T CVs reward market awareness, quick decision-making evidence, and numerical agility. Trading simulations and PnL awareness stand out.',
    wm: 'WM CVs need relationship management evidence, client service orientation, and product knowledge.',
    cf: 'CF/FP&A CVs should show budgeting, forecasting, variance analysis, and business partnering with commercial storytelling.',
    insurance: 'Insurance CVs benefit from actuarial exam progress, pricing/reserving exposure, and regulatory knowledge (Solvency II).',
    risk: 'Risk CVs need regulatory framework knowledge (Basel, FCA, MiFID), risk methodologies (VaR, stress testing), and FRM/CFA certifications.',
    retailbank: 'Retail banking CVs should emphasise customer outcomes, product knowledge, and quantified sales/service targets.',
    fintech: 'Fintech CVs should blend financial domain knowledge with technical/product fluency and platform understanding.'
  };

  const indLabel = industryLabels[industry] || 'Finance';
  const indGuide = industryGuidance[industry] || '';
  const roleContext = jobRole ? `Target role: ${jobRole}.` : '';
  const jdContext = jdText && jdText.length > 50
    ? `\n\nJob Description provided:\n${jdText.substring(0, 1500)}`
    : '';

  const prompt = `You are an elite finance CV expert with 15 years of experience at top investment banks and asset managers. You have reviewed thousands of CVs for ${indLabel} roles.

Analyse this CV for a ${indLabel} role. ${roleContext}${jdContext}

CV TEXT:
${cvText.substring(0, 12000)}

Industry guidance for ${indLabel}: ${indGuide}

Return ONLY a valid JSON object (no markdown, no backticks):
{
  "overallScore": <0-100 integer>,
  "scoreTitle": <"Low Interview Probability"|"Low-Medium Probability"|"Good Interview Probability"|"High Interview Probability">,
  "scoreVerdict": <2 specific sentences about this CV's chances for ${indLabel} roles>,
  "pills": [<3-4 short label strings>],
  "pillColors": [<"red"|"amber"|"green" for each pill>],
  "issueTags": [<REQUIRED — always include this key, even if empty. Array of 1-6 tags from this FIXED list ONLY that this CV genuinely exhibits: "weak_summary","duties_not_outcomes","no_market_interest_evidence","generic_not_tailored","no_quantified_achievements","missing_keywords","weak_formatting","no_leadership_evidence","cv_too_long","no_interview_prep_signal". Most real CVs exhibit at least 1-2 of these — be honest, not overly cautious.>],
  "breakdown": [
    {"label":"ATS Compatibility","score":<0-100>},
    {"label":"Keyword Density","score":<0-100>},
    {"label":"Formatting","score":<0-100>},
    {"label":"Impact & Results","score":<0-100>},
    {"label":"Readability","score":<0-100>}
  ],
  "issues": [
    {
      "severity": <"red"|"amber"|"green">,
      "icon": <single emoji>,
      "title": <specific issue title>,
      "description": <2 sentences: what is wrong AND how to fix it, specific to ${indLabel}>
    }
  ],
  "keywordsPresent": [<6-8 keywords found in the CV relevant to ${indLabel}>],
  "keywordsMissing": [<8-10 important keywords missing for ${indLabel} roles>],
  "jdMatchScore": ${jdText && jdText.length > 50 ? '<0-100 match score against the provided JD>' : 'null'},
  "jdMissingTerms": ${jdText && jdText.length > 50 ? '[<6-8 specific terms from JD missing in CV>]' : 'null'}
}

Rules:
- Be brutally specific — no generic advice, reference actual content from the CV
- Issues array: 4-6 items ordered red → amber → green
- Score scoring guide: 80+ = genuinely strong for this sub-sector, 65-79 = good with fixable gaps, 48-64 = fair/below average, below 48 = significant issues
- ${indLabel === 'Investment Banking' ? 'For IB: penalise heavily if CV is not 1 page, has no deal/pitch experience, or lacks technical modelling skills' : ''}
- Reference specific firms, tools, or qualifications mentioned in the CV`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        // Thinking tokens count against this; 4096 could cut the JSON off mid-way.
        max_tokens: 8000,
        // NOTE: do NOT send `temperature` — claude-sonnet-5 rejects it with
        // "`temperature` is deprecated for this model" (HTTP 400), which made
        // every scan fall back to the heuristic scorer.
        messages: [{ role: 'user', content: prompt }]
      })
    });

    const data = await response.json();

    // Real token usage per scan, so costs are measured rather than estimated.
    if (data.usage) {
      const inT = data.usage.input_tokens || 0, outT = data.usage.output_tokens || 0;
      console.log('usage ' + JSON.stringify({ endpoint: 'analyse', in: inT, out: outT, usd: +(inT * 2e-6 + outT * 1e-5).toFixed(4) }));
    }

    if (data.error) {
      console.error('Anthropic error:', data.error);
      console.error('AI analysis error:', data.error.message);
      // Details stay in the server logs (Vercel → Logs), not in the response.
      return res.status(500).json({ error: 'Analysis temporarily unavailable. Please try again.' });
    }

    const raw = data.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('');

    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      // Log enough to actually diagnose this — content block types present,
      // and the first 500 chars of raw text, so we can see what came back
      // instead of guessing blind.
      console.error('JSON extraction failed. Content block types:',
        Array.isArray(data.content) ? data.content.map(b => b.type) : typeof data.content);
      console.error('Raw text (first 500 chars):', raw.slice(0, 500), '| stop_reason:', data.stop_reason);
      return res.status(500).json({ error: 'Invalid AI response format' });
    }

    let result;
    try { result = JSON.parse(jsonMatch[0]); }
    catch (pe) {
      console.error('JSON parse failed:', pe.message, '| stop_reason:', data.stop_reason, '| output_tokens:', data.usage && data.usage.output_tokens);
      return res.status(500).json({ error: 'Invalid AI response format' });
    }
    result.industry = industry;

    // Diagnostic: confirms issueTags is actually present in the AI's response,
    // visible in Vercel function logs — kept lightweight, not full CV content.
    console.log('issueTags returned:', Array.isArray(result.issueTags) ? result.issueTags : 'MISSING/INVALID', '| industry:', industry);

    return res.status(200).json({ success: true, result });

  } catch (err) {
    console.error('Analysis error:', err && err.message, err && err.cause ? '| cause: ' + (err.cause.code || err.cause.message) : '');
    return res.status(500).json({ error: 'Analysis temporarily unavailable. Please try again.' });
  }
}
