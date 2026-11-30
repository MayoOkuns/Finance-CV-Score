// Post-payment "claim": turns a completed CV Pro Stripe payment into a ready-to-use
// account, so the buyer only has to choose a password.
//
// POST { session_id, password? }
//   - without password: verifies the payment with Stripe, records the purchase
//     (idempotent, same row the webhook writes) and returns the buyer's email so the
//     page can pre-fill it.
//   - with password: also creates the account for that email, already confirmed,
//     and the page then signs the buyer in. If an account already exists for the
//     email it is NEVER touched; we return { exists: true } and the page asks the
//     buyer to sign in with their existing password.
//
// Why this is safe: the Stripe Checkout Session id (cs_...) is a long random value
// that only the buyer's browser receives (Stripe puts it in the return URL). We check
// it with Stripe, so a made-up id or an unpaid one gets nothing. The password is
// passed straight to Supabase and is never logged or stored by us.
//
// Env: STRIPE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY (all already used by webhook.js)

const rateLimitMap = new Map();
const RATE_LIMIT = 20;
const WINDOW_MS = 10 * 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, resetAt: now + WINDOW_MS };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + WINDOW_MS; }
  entry.count++;
  rateLimitMap.set(ip, entry);
  return entry.count > RATE_LIMIT;
}

export const SESSION_ID_RE = /^cs_(live|test)_[A-Za-z0-9]{10,250}$/;

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });

  const stripeSecret = process.env.STRIPE_SECRET_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!stripeSecret || !supabaseUrl || !serviceKey) return res.status(500).json({ error: 'Server not configured' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const sessionId = String(body?.session_id || '').trim();
  const password = body?.password == null ? null : String(body.password);
  if (!SESSION_ID_RE.test(sessionId)) return res.status(400).json({ error: 'invalid_session' });
  if (password !== null && (password.length < 8 || password.length > 72)) {
    return res.status(400).json({ error: 'weak_password', message: 'Please choose a password of at least 8 characters.' });
  }

  try {
    // 1. Ask Stripe whether this really is a paid one-time checkout.
    const sr = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Bearer ${stripeSecret}` }
    });
    if (!sr.ok) return res.status(404).json({ error: 'payment_not_found' });
    const s = await sr.json();
    if (s.mode !== 'payment') return res.status(400).json({ error: 'not_a_cvpro_payment' });
    if (s.payment_status !== 'paid') return res.status(402).json({ error: 'not_paid', message: 'Your payment has not been confirmed yet. Please wait a moment and refresh.' });
    const email = String(s.customer_details?.email || s.customer_email || '').trim().toLowerCase();
    if (!email) return res.status(422).json({ error: 'no_email' });

    // 2. Record the purchase now (the webhook writes the same row; the unique
    //    stripe_session_id makes whichever comes second a no-op), so access works
    //    immediately instead of racing the webhook.
    const SB = { 'Content-Type': 'application/json', apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
    const ins = await fetch(`${supabaseUrl}/rest/v1/cv_pro_purchases`, {
      method: 'POST',
      headers: { ...SB, Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ email, stripe_session_id: s.id, amount: (s.amount_total || 799) / 100 })
    });
    if (!ins.ok) {
      console.error('claim-cvpro: purchase record failed:', ins.status);
      return res.status(500).json({ error: 'temporarily_unavailable' });
    }

    if (password === null) return res.status(200).json({ success: true, email });

    // 3. Create the account, pre-confirmed (the Stripe payment is the proof of the buyer).
    const cr = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
      method: 'POST', headers: SB,
      body: JSON.stringify({ email, password, email_confirm: true })
    });
    if (cr.ok) {
      const u = await cr.json().catch(() => ({}));
      if (u && u.id) {   // best-effort cross-reference; the profile row may not exist yet
        fetch(`${supabaseUrl}/rest/v1/profiles?id=eq.${u.id}`, { method: 'PATCH', headers: SB, body: JSON.stringify({ cv_pro_purchased: true }) }).catch(() => {});
      }
      return res.status(200).json({ success: true, email, created: true });
    }
    const err = await cr.json().catch(() => ({}));
    const code = String(err.error_code || err.code || '');
    const msg = String(err.msg || err.message || err.error_description || '');
    if (code === 'email_exists' || /already (been )?registered|already exists/i.test(msg)) {
      return res.status(200).json({ success: true, email, exists: true });
    }
    if (code === 'weak_password' || /password/i.test(msg)) {
      return res.status(400).json({ error: 'weak_password', message: 'That password was not accepted. Please try a longer or less common one.' });
    }
    console.error('claim-cvpro: account creation failed:', cr.status, code);
    return res.status(500).json({ error: 'temporarily_unavailable' });
  } catch (e) {
    console.error('claim-cvpro error:', e.message);
    return res.status(500).json({ error: 'temporarily_unavailable' });
  }
}
