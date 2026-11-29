// Checks whether someone has a CV Pro purchase, so a returning customer is
// recognised instead of being asked to pay again. CV Pro is accountless, so
// purchases are keyed by the email used at checkout.
//
// Two ways in:
//  1. SIGNED IN (preferred): Authorization: Bearer <supabase access token>.
//     The server verifies the token with Supabase and uses the CONFIRMED email
//     on the account. Returns { purchased, email, verified: true }.
//  2. Legacy: { email } in the body (used by the email gate). The email is
//     NOT verified, so this only returns a boolean { purchased }.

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

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');

  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return res.status(500).json({ error: 'Server not configured' });
    }

    let email = '';
    let verified = false;
    const auth = await verifiedEmailFromToken(req, supabaseUrl);
    if (auth.present) {
      if (!auth.valid) return res.status(401).json({ error: 'invalid_session' });
      email = auth.email;
      verified = true;
    } else {
      let body = req.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
      email = (body?.email || '').trim().toLowerCase();
      if (!email) return res.status(200).json({ purchased: false });
    }

    const res2 = await fetch(
      `${supabaseUrl}/rest/v1/cv_pro_purchases?email=eq.${encodeURIComponent(email)}&select=id&limit=1`,
      { headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${serviceKey}` } }
    );
    if (!res2.ok) {
      console.error('check-cvpro query failed:', await res2.text());
      return res.status(200).json({ purchased: false }); // fail safe, not fail open
    }
    const rows = await res2.json();
    const purchased = Array.isArray(rows) && rows.length > 0;
    // Only reveal the email back to a caller who proved they own it.
    return res.status(200).json(verified ? { purchased, email, verified: true } : { purchased });
  } catch (err) {
    console.error('check-cvpro error:', err.message);
    return res.status(200).json({ purchased: false });
  }
}
