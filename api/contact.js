// Vercel serverless function: contact form -> Resend email
// Requires the RESEND_API_KEY environment variable (set in the Vercel dashboard).
// The from-address domain must be verified in Resend (DNS records on Cloudflare).

const RESEND_URL = 'https://api.resend.com/emails';
const TO = 'mert@vegasvoguewoodworks.com';
const FROM = 'Vegas Vogue Woodworks <leads@vegasvoguewoodworks.com>';
const BRASS = '#b08d57';
const INK = '#16130f';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const field = (label, value) =>
  value
    ? `<tr><td style="padding:8px 16px 8px 0;color:${BRASS};font-size:11px;letter-spacing:2px;text-transform:uppercase;white-space:nowrap;vertical-align:top">${label}</td>
       <td style="padding:8px 0;color:${INK};font-size:15px">${esc(value)}</td></tr>`
    : '';

// Signs that an inquiry is spam. Flagged inquiries are still emailed to us, marked as possible
// spam, so a wrong guess never loses a customer. They get no auto-reply and are not counted as leads.
const MIN_FILL_MS = 3000;
const LINK = /https?:\/\/|www\./i;

export function spamSigns(b) {
  const signs = [];
  // Sent by the form's script; absent without JavaScript or on a page opened before this was added.
  if (typeof b.elapsed_ms === 'number' && b.elapsed_ms < MIN_FILL_MS) signs.push('sent within 3 seconds');
  if ([b.name, b.phone, b.location].some((v) => LINK.test(String(v || '')))) signs.push('link in a contact field');
  // Plain links in the message are fine: the form invites inspiration links.
  if (/<a\s|\[url/i.test(String(b.message || ''))) signs.push('link code in the message');
  if (String(b.phone || '').replace(/\D/g, '').length < 7) signs.push('phone number too short');
  return signs;
}

async function sendEmail(apiKey, payload) {
  const res = await fetch(RESEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const wantsJson = (req.headers.accept || '').includes('application/json');
  // counted: false tells the page to thank the visitor without recording a lead
  const finish = (ok, counted = true) =>
    wantsJson
      ? res.status(ok ? 200 : 500).json(ok && !counted ? { ok, counted } : { ok })
      : res.redirect(303, ok ? '/thank-you/' : '/contact/?error=1');

  const b = req.body || {};

  // honeypot: bots fill the hidden "company" field — pretend success, but don't count a lead
  if (b.company) {
    console.log('Inquiry dropped: hidden field was filled');
    return finish(true, false);
  }

  const name = String(b.name || '').trim().slice(0, 200);
  const phone = String(b.phone || '').trim().slice(0, 60);
  const email = String(b.email || '').trim().slice(0, 200);
  const location = String(b.location || '').trim().slice(0, 200);
  const projectType = String(b.project_type || '').trim().slice(0, 100);
  const budget = String(b.budget || '').trim().slice(0, 100);
  const message = String(b.message || '').trim().slice(0, 5000);

  if (!name || !phone) {
    return wantsJson
      ? res.status(400).json({ ok: false, error: 'Name and phone are required.' })
      : res.redirect(303, '/contact/?error=1');
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY is not set');
    return finish(false);
  }

  const signs = spamSigns(b);
  if (signs.length) console.log('Inquiry flagged as possible spam:', signs.join(', '));

  const lead = {
    from: FROM,
    to: [TO],
    ...(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { reply_to: email } : {}),
    subject: `${signs.length ? '[Possible spam] ' : ''}New project inquiry — ${name}${location ? ` (${location})` : ''}`,
    html: `
      <div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:32px 24px;color:${INK}">
        <p style="font-size:11px;letter-spacing:3px;text-transform:uppercase;color:${BRASS};margin:0 0 6px">New Lead — vegasvoguewoodworks.com</p>
        <h1 style="font-size:26px;font-weight:500;margin:0 0 24px">${esc(name)}</h1>
        <table style="border-collapse:collapse;width:100%">
          ${field('Phone', phone)}
          ${field('Email', email)}
          ${field('Location', location)}
          ${field('Project', projectType)}
          ${field('Budget', budget)}
          ${field('Message', message)}
          ${field('Possible spam', signs.join(', '))}
        </table>
        <p style="margin-top:28px"><a href="tel:${esc(phone.replace(/[^+\d]/g, ''))}" style="background:${BRASS};color:${INK};text-decoration:none;padding:12px 24px;font-family:Arial,sans-serif;font-size:12px;letter-spacing:2px;text-transform:uppercase">Call ${esc(name)}</a></p>
      </div>`,
  };

  try {
    await sendEmail(apiKey, lead);
  } catch (err) {
    console.error('Lead email failed:', err);
    return finish(false);
  }

  if (signs.length) return finish(true, false);

  // auto-reply to the customer (best effort — never fails the submission)
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    try {
      await sendEmail(apiKey, {
        from: FROM,
        to: [email],
        reply_to: TO,
        subject: 'We received your inquiry — Vegas Vogue Woodworks',
        html: `
          <div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:32px 24px;color:${INK}">
            <p style="font-size:11px;letter-spacing:3px;text-transform:uppercase;color:${BRASS};margin:0 0 6px">Vegas Vogue Woodworks</p>
            <h1 style="font-size:26px;font-weight:500;margin:0 0 20px">Thank you, ${esc(name.split(' ')[0])}.</h1>
            <p style="font-size:15px;line-height:1.7">We've received your project inquiry and one of our design team will reach out within one business day.</p>
            <p style="font-size:15px;line-height:1.7">If you'd like to talk sooner, call or WhatsApp us at <a href="tel:+17023431078" style="color:${BRASS}">(702) 343-1078</a> — you'll speak directly with the people who design and build every piece.</p>
            <p style="font-size:15px;line-height:1.7;margin-top:24px">— Mert &amp; the Vegas Vogue Woodworks team<br>
            <span style="font-size:13px;color:#777">2915 Losee Road #107, North Las Vegas, NV 89030</span></p>
          </div>`,
      });
    } catch (err) {
      console.error('Auto-reply failed (non-fatal):', err);
    }
  }

  return finish(true);
}
