// FREE "Role Match": which specific finance job titles does this CV's evidence fit best?
//
// The model scores the CV against ~46 specific job titles; THIS CODE validates the
// output, clamps the numbers, and does the ranking, so a malformed or
// over-flattering response can't distort what the visitor sees.
//
// Cost control: per-IP limiter + the same shared daily circuit breaker as
// /api/analyse (increment_daily_analysis). No temperature is sent
// (claude-sonnet-5 rejects it). The CV is never stored. Only anonymised numbers are
// logged (top role + the fit for each role); no CV text, email or IP. See logMatch().

const rateLimitMap = new Map();
const RATE_LIMIT = 8;
const WINDOW_MS = 10 * 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, resetAt: now + WINDOW_MS };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + WINDOW_MS; }
  entry.count++;
  rateLimitMap.set(ip, entry);
  return entry.count > RATE_LIMIT;
}

// Sector labels (ids match the scorer's industry buttons, so a Role Match result
// can hand straight over to the CV score for that sector).
export const SECTOR_LABELS = {
  ib: 'Investment Banking', am: 'Asset Management', pe: 'Private Equity & Venture', hf: 'Hedge Funds',
  er: 'Research & Economics', st: 'Sales & Trading', wm: 'Wealth Management', cf: 'Corporate Finance / FP&A',
  insurance: 'Insurance / Actuarial', risk: 'Risk & Compliance', retailbank: 'Retail / Commercial Banking', fintech: 'Fintech'
};

// Specific entry-level / early-career UK finance job titles. Fixed order = deterministic tie-break.
export const ROLES = [
  { id: 'ib_ma', sector: 'ib', title: 'M&A Investment Banking Analyst', guide: 'Deal/pitch exposure, valuation (DCF, comps, precedent transactions), Excel and PowerPoint modelling, M&A interest, high-pressure work, strong academics.' },
  { id: 'ib_ecm', sector: 'ib', title: 'Equity Capital Markets (ECM) Analyst', guide: 'IPO/follow-on awareness, equity market knowledge, valuation and comps, interest in pricing/bookbuild, quick turnaround.' },
  { id: 'ib_dcm', sector: 'ib', title: 'Debt Capital Markets (DCM) Analyst', guide: 'Bond and credit market knowledge, issuance and pricing, rates and credit spreads, interest in syndicate work.' },
  { id: 'ib_lev', sector: 'ib', title: 'Leveraged Finance Analyst', guide: 'Credit analysis, LBO/capital structure modelling, covenants, debt financing exposure.' },
  { id: 'ib_restr', sector: 'ib', title: 'Restructuring & Special Situations Analyst', guide: 'Distressed/credit analysis, liquidity and cash-flow forecasting, insolvency/legal awareness, modelling under pressure.' },
  { id: 'am_geq', sector: 'am', title: 'Global Equity Investment Analyst', guide: 'Stock pitches, company and sector research, valuation, Bloomberg/FactSet, investment society, CFA progress.' },
  { id: 'am_fi', sector: 'am', title: 'Fixed Income / Credit Investment Analyst', guide: 'Bond and credit analysis, rates and spreads, issuer research, CFA progress.' },
  { id: 'am_multi', sector: 'am', title: 'Multi-Asset Investment Analyst', guide: 'Asset allocation, macro awareness, fund/ETF selection, portfolio construction exposure.' },
  { id: 'am_perf', sector: 'am', title: 'Performance & Attribution Analyst', guide: 'Performance measurement and attribution, GIPS, benchmark/returns analysis, Excel/Python/SQL, data accuracy, client reporting.' },
  { id: 'am_port', sector: 'am', title: 'Portfolio Analyst / Portfolio Management Assistant', guide: 'Portfolio monitoring, trade support, exposure and risk analysis, Bloomberg, attention to detail.' },
  { id: 'am_quant', sector: 'am', title: 'Quantitative Investment Analyst', guide: 'Python/R, statistics, factor or backtesting projects, systematic strategies.' },
  { id: 'am_esg', sector: 'am', title: 'ESG / Sustainable Investment Analyst', guide: 'ESG ratings and data, stewardship/engagement, sustainability research, regulation (SFDR, TCFD).' },
  { id: 'am_ops', sector: 'am', title: 'Investment Operations Analyst', guide: 'Trade settlement, reconciliations, fund accounting, process improvement, controls, attention to detail.' },
  { id: 'pe_buyout', sector: 'pe', title: 'Private Equity Investment Analyst', guide: 'Prior IB/consulting/transaction experience, LBO modelling, deal workstreams, due diligence, quantified deal exposure.' },
  { id: 'pe_vc', sector: 'pe', title: 'Venture Capital Analyst', guide: 'Startup/tech sourcing, market mapping, startup or founder experience, product thinking, investment memos.' },
  { id: 'pe_credit', sector: 'pe', title: 'Private Credit Analyst', guide: 'Credit analysis, direct lending, covenants, leveraged structures, financial modelling.' },
  { id: 'pe_infra', sector: 'pe', title: 'Infrastructure / Real Assets Investment Analyst', guide: 'Project finance or real-estate modelling, long-term cash flows, regulation, energy/transport exposure.' },
  { id: 'hf_fund', sector: 'hf', title: 'Fundamental Equity (Long/Short) Analyst', guide: 'Differentiated independent stock ideas, valuation, own research or trading track record.' },
  { id: 'hf_quant', sector: 'hf', title: 'Quantitative Researcher', guide: 'Advanced maths/statistics/computer science, Python/C++, research projects, competition results, machine learning.' },
  { id: 'hf_macro', sector: 'hf', title: 'Macro Research Analyst', guide: 'Macroeconomic analysis, rates/FX/commodities understanding, economics background, written market views.' },
  { id: 'er_eq', sector: 'er', title: 'Sell-Side Equity Research Analyst', guide: 'Sector specialism, financial models, published notes or newsletters, company coverage, strong writing, CFA progress.' },
  { id: 'er_credit', sector: 'er', title: 'Credit Research Analyst', guide: 'Issuer and credit analysis, bond market knowledge, written credit notes, ratios and covenants.' },
  { id: 'er_econ', sector: 'er', title: 'Economist / Macro Strategist', guide: 'Economics degree, econometrics, data analysis, written macro commentary, policy awareness.' },
  { id: 'st_sales', sector: 'st', title: 'Markets Sales Analyst', guide: 'Client communication, market commentary, relationship building, cross-asset product knowledge, competitiveness.' },
  { id: 'st_trade', sector: 'st', title: 'Trading Analyst (Equities / FX / Rates)', guide: 'Market awareness, mental maths, trading simulation or PnL experience, risk judgement, composure under pressure.' },
  { id: 'st_strat', sector: 'st', title: 'Strats / Structuring Analyst', guide: 'Maths and coding (Python, C++), derivatives and pricing knowledge, building tools for trading desks.' },
  { id: 'wm_pb', sector: 'wm', title: 'Private Banking Analyst', guide: 'High-net-worth client service, relationship management, banking/product knowledge, business development.' },
  { id: 'wm_plan', sector: 'wm', title: 'Financial Planning Analyst / Paraplanner', guide: 'Pensions/tax/investments knowledge, CISI/IFS/CFP progress, report writing, client suitability.' },
  { id: 'wm_dim', sector: 'wm', title: 'Discretionary Investment Management Assistant', guide: 'Model portfolios, client portfolio construction, market research, client reporting, CFA/IMC progress.' },
  { id: 'cf_fpa', sector: 'cf', title: 'FP&A Analyst', guide: 'Budgeting, forecasting, variance analysis, business partnering, Excel/ERP/BI tools, ACA/ACCA/CIMA progress.' },
  { id: 'cf_corpdev', sector: 'cf', title: 'Corporate Development / In-house M&A Analyst', guide: 'M&A and valuation modelling, strategy projects, integration, corporate environment exposure.' },
  { id: 'cf_treasury', sector: 'cf', title: 'Treasury Analyst', guide: 'Cash management, FX and interest-rate risk, liquidity forecasting, bank relationships, ACT progress.' },
  { id: 'cf_reporting', sector: 'cf', title: 'Financial Reporting / Accounting Analyst', guide: 'IFRS/UK GAAP, month-end close, consolidation, ACA/ACCA progress, controls.' },
  { id: 'cf_tas', sector: 'cf', title: 'Transaction Services / Valuations Analyst (Advisory)', guide: 'Big Four/advisory exposure, due diligence, valuation, financial analysis, quality-of-earnings work.' },
  { id: 'ins_act', sector: 'insurance', title: 'Actuarial Analyst', guide: 'Actuarial exam progress (IFoA), strong maths/statistics, pricing/reserving, R/Python/SQL, Solvency II.' },
  { id: 'ins_uw', sector: 'insurance', title: 'Underwriting Analyst', guide: 'Risk assessment, insurance market knowledge, pricing, data analysis, broker/client interaction.' },
  { id: 'ins_cat', sector: 'insurance', title: 'Catastrophe / Risk Modelling Analyst', guide: 'Modelling, GIS/data skills, statistics, natural-catastrophe or climate risk exposure, Python/SQL.' },
  { id: 'risk_mkt', sector: 'risk', title: 'Market Risk Analyst', guide: 'VaR and stress testing, derivatives/pricing knowledge, quantitative skills, Python/SQL, FRM.' },
  { id: 'risk_credit', sector: 'risk', title: 'Credit Risk Analyst', guide: 'Credit modelling and ratings, PD/LGD/EAD, IFRS 9, lending portfolios, FRM.' },
  { id: 'risk_comp', sector: 'risk', title: 'Compliance / Regulatory Analyst', guide: 'FCA/MiFID regulatory knowledge, monitoring and controls testing, policy work, attention to detail, writing.' },
  { id: 'risk_fincrime', sector: 'risk', title: 'Financial Crime (AML/KYC) Analyst', guide: 'KYC/AML investigation, sanctions, due diligence, Money Laundering Regulations, attention to detail.' },
  { id: 'rb_comm', sector: 'retailbank', title: 'Commercial Banking Graduate / Relationship Associate', guide: 'SME/corporate client relationships, credit awareness, sales or service targets, business development.' },
  { id: 'rb_credit', sector: 'retailbank', title: 'Credit Analyst (Commercial Lending)', guide: 'Financial statement analysis, credit memos, ratio analysis, lending structures, cash-flow modelling.' },
  { id: 'ft_prod', sector: 'fintech', title: 'Product / Business Analyst (Fintech)', guide: 'Product thinking, requirements gathering, SQL, metrics, payments/lending domain knowledge.' },
  { id: 'ft_data', sector: 'fintech', title: 'Data Analyst (Finance / Fintech)', guide: 'SQL, Python, dashboards (Tableau/Power BI), finance data analysis, experimentation.' },
  { id: 'ft_strat', sector: 'fintech', title: 'Strategy & Operations Associate (Fintech)', guide: 'Structured problem solving, market sizing, operating metrics, startup or consulting exposure, cross-functional delivery.' }
];
const ROLE_BY_ID = new Map(ROLES.map((r, i) => [r.id, { ...r, order: i }]));
const MIN_VALID = 40;     // of ROLES.length: reject output that skipped too many roles
const TOP_N = 5, OTHERS_N = 7;
const ROLES_VERSION = 'rm2-' + ROLES.length;   // changes whenever the role list size changes; bump manually if titles change

const clean = (v, max) => String(v == null ? '' : v)
  .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// Turns the model's raw JSON into the safe, ranked structure the page renders.
// The model supplies a 0-100 fit for EVERY role and short evidence/gap text for its
// highest-rated ones; this code validates, clamps and does the ranking. Returns null
// if unusable. Exported for tests.
export function buildRanking(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.fits)) return null;
  const fitById = new Map();
  raw.fits.forEach(f => {
    if (!f || !ROLE_BY_ID.has(f.id) || fitById.has(f.id)) return;     // unknown or duplicate id
    if (f.fit == null || f.fit === '') return;
    const fit = Number(f.fit);
    if (!isFinite(fit)) return;
    fitById.set(f.id, Math.max(0, Math.min(100, Math.round(fit))));
  });
  if (fitById.size < MIN_VALID) return null;                          // model skipped too many roles
  const detail = new Map();
  (Array.isArray(raw.details) ? raw.details : []).forEach(d => {
    if (!d || !ROLE_BY_ID.has(d.id) || detail.has(d.id)) return;
    detail.set(d.id, { evidence: clean(d.evidence, 240), gap: clean(d.gap, 240) });
  });
  const ranked = [...fitById.entries()]
    .map(([id, fit]) => ({ ...ROLE_BY_ID.get(id), fit }))
    .sort((a, b) => b.fit - a.fit || a.order - b.order);
  const base = r => ({ id: r.id, title: r.title, sector: r.sector, sectorLabel: SECTOR_LABELS[r.sector], fit: r.fit });
  return {
    // `all` = every validated role's fit (id -> 0-100). Used only for anonymised
    // logging server-side; the handler strips it before responding.
    all: Object.fromEntries(ranked.map(r => [r.id, r.fit])),
    headline: clean(raw.headline, 260),
    top: ranked.slice(0, TOP_N).map(r => ({ ...base(r), evidence: (detail.get(r.id) || {}).evidence || '', gap: (detail.get(r.id) || {}).gap || '' })),
    others: ranked.slice(TOP_N, TOP_N + OTHERS_N).map(base)
  };
}

// Fire-and-forget anonymised log of a completed match: which role came top and the fit
// for every role. Needs SUPABASE_URL + SUPABASE_SERVICE_KEY (the table has no public
// access). Never throws, never delays the user for long, and never blocks the response
// if Supabase is down or the table doesn't exist yet. Exported for tests.
export async function logMatch(full, env = process.env, fetchFn = fetch) {
  try {
    const url = env.SUPABASE_URL, key = env.SUPABASE_SERVICE_KEY;
    if (!url || !key || !full || !full.all || !full.top || !full.top[0]) return false;
    const top = full.top[0];
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2500);
    try {
      const r = await fetchFn(`${url}/rest/v1/role_match_results`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}`, Prefer: 'return=minimal' },
        body: JSON.stringify({ roles_version: ROLES_VERSION, top_role: top.id, top_sector: top.sector, top_fit: top.fit, fits: full.all }),
        signal: ctl.signal
      });
      if (!r.ok) console.warn('role-match log failed (non-fatal):', r.status);
      return r.ok;
    } finally { clearTimeout(timer); }
  } catch (e) { console.warn('role-match log failed (non-fatal):', e.message); return false; }
}

export default async function handler(req, res) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please wait a few minutes before trying again.' });
  }

  const origin = req.headers.origin || '';
  const allowed = ['https://financecareervault.com', 'https://www.financecareervault.com'];
  res.setHeader('Access-Control-Allow-Origin', allowed.includes(origin) ? origin : '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const cvText = String((req.body && req.body.cvText) || '');
  if (cvText.trim().length < 150) {
    return res.status(400).json({ error: 'Please paste more of your CV so we can match it properly.' });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API not configured' });

  // Shared daily circuit breaker (same counter as /api/analyse). Fails open.
  const DAILY_CAP = parseInt(process.env.DAILY_ANALYSIS_CAP || '500', 10);
  try {
    const supabaseUrl = process.env.SUPABASE_URL, anon = process.env.SUPABASE_ANON_KEY;
    if (supabaseUrl && anon) {
      const rpcRes = await fetch(`${supabaseUrl}/rest/v1/rpc/increment_daily_analysis`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: anon, Authorization: `Bearer ${anon}` },
        body: JSON.stringify({})
      });
      if (rpcRes.ok) {
        const count = await rpcRes.json();
        if (typeof count === 'number' && count > DAILY_CAP) {
          return res.status(429).json({ error: "We've hit today's free analysis limit. Please try again tomorrow.", capReached: true });
        }
      }
    }
  } catch (e) { console.warn('role-match cap check failed (failing open):', e.message); }

  const roleBlock = ROLES.map(r => `- "${r.id}" = ${r.title} (${SECTOR_LABELS[r.sector]}): ${r.guide}`).join('\n');
  const prompt = `You are a careful, honest finance careers adviser. A candidate has pasted their CV. Judge how well the EVIDENCE ALREADY IN THIS CV matches what recruiters typically look for in each of ${ROLES.length} specific entry-level / early-career UK finance job titles.

CV TEXT:
${cvText.substring(0, 12000)}

The ${ROLES.length} roles and what typically signals fit:
${roleBlock}

Rules:
- "fit" is an integer 0-100 for EVERY role: how strongly the CV's actual evidence (experience, qualifications, tools, projects, societies, skills, interests) matches that specific role. It is NOT the quality of the CV and NOT a prediction of getting hired.
- Be discriminating and honest. Distinguish between roles, including roles in the same area: different titles reward different evidence (e.g. M&A vs ECM, equity analyst vs performance analyst), so do not give similar roles identical scores unless the evidence truly is identical. Reserve 80+ for genuinely strong, specific evidence. If the CV has little finance evidence at all, scores should be low across the board.
- Do not reward a role merely because the candidate's job title or employer name sounds related; look at what they actually did.
- For roles that normally require prior experience (e.g. private equity, hedge funds), score on what the CV actually shows, not on the prestige of the role.
- "details": give "evidence" and "gap" ONLY for the 7 roles you rate highest. "evidence": at most 25 words citing specific items that really appear in this CV (firms, tools, qualifications, projects). If there is no direct evidence write "No direct evidence in the CV." "gap": at most 25 words on the single most useful thing missing for that role.
- Never invent anything that is not in the CV.
- If the text is clearly NOT a CV or resume, set "looksLikeCv" to false.

Return ONLY valid JSON (no markdown, no backticks) with exactly this shape. "fits" has one object for EVERY role id, each once; "details" has exactly 7 objects:
{
  "looksLikeCv": <true|false>,
  "headline": <one specific sentence, at most 30 words, on where this CV is currently strongest, without promising any outcome>,
  "fits": [{"id":"ib_ma","fit":<0-100>}, {"id":"ib_ecm","fit":<0-100>}, ... one for each of: ${ROLES.map(r => r.id).join(', ')}],
  "details": [{"id":"<one of your 7 highest-rated ids>","evidence":"...","gap":"..."}, ...]
}`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      // NOTE: no `temperature` (claude-sonnet-5 rejects it). Thinking tokens count
      // against max_tokens, so this is deliberately generous.
      body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 6000, messages: [{ role: 'user', content: prompt }] })
    });
    const data = await response.json();

    if (data.usage) {
      const inT = data.usage.input_tokens || 0, outT = data.usage.output_tokens || 0;
      console.log('usage ' + JSON.stringify({ endpoint: 'role-match', in: inT, out: outT, usd: +(inT * 2e-6 + outT * 1e-5).toFixed(4) }));
    }
    if (data.error) {
      console.error('role-match model error:', data.error.type, data.error.message);
      return res.status(500).json({ error: 'Role Match is temporarily unavailable. Please try again.' });
    }

    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const m = text.match(/\{[\s\S]*\}/);
    let parsed = null;
    try { parsed = m ? JSON.parse(m[0]) : null; } catch (e) { parsed = null; }
    if (!parsed) {
      console.error('role-match: JSON extraction failed. Raw (first 300):', text.slice(0, 300));
      return res.status(500).json({ error: 'Role Match is temporarily unavailable. Please try again.' });
    }
    if (parsed.looksLikeCv === false) {
      return res.status(422).json({ error: "That doesn't look like a CV. Please paste or upload your CV text." });
    }
    const full = buildRanking(parsed);
    if (!full) {
      console.error('role-match: unusable ranking', JSON.stringify(parsed).slice(0, 300));
      return res.status(500).json({ error: 'Role Match is temporarily unavailable. Please try again.' });
    }
    const { all, ...result } = full;
    await logMatch(full);            // bounded by a 2.5s timeout; failure never affects the response
    return res.status(200).json({ success: true, result });
  } catch (err) {
    console.error('role-match error:', err.message);
    return res.status(500).json({ error: 'Role Match is temporarily unavailable. Please try again.' });
  }
}
