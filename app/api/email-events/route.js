import { createHmac, timingSafeEqual } from 'crypto';
import { sendAlert } from '@/lib/siteAlerts';

export const runtime = 'nodejs';

const MAX_AGE_SECONDS = 5 * 60;
const REFERENCE = /\b(?:DM-[A-Z]{2}\d{4}|RD-\d{8}-[A-Z0-9]{6})\b/;
// The subjects of the emails that carry a request to the person who answers it.
const REQUEST_SUBJECT = /^(?:\[NEW QUOTE\]|New portfolio request)/;
const PROBLEMS = {
  'email.bounced': 'serverul destinatarului l-a respins',
  'email.complained': 'destinatarul l-a marcat ca spam',
  'email.failed': 'n-a putut să-l trimită',
  'email.suppressed': 'l-a oprit, fiindcă adresa e blocată în Resend > Suppressions',
};

// Resend signs "<id>.<timestamp>.<body>", as described at docs.svix.com.
function isSigned(body, headers, secret) {
  const id = headers.get('svix-id');
  const timestamp = headers.get('svix-timestamp');
  if (!id || !(Math.abs(Date.now() / 1000 - Number(timestamp)) <= MAX_AGE_SECONDS)) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  if (!key.length) return false;
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest();
  return (headers.get('svix-signature') || '').split(' ').some((entry) => {
    const [version, signature = ''] = entry.split(',');
    const given = Buffer.from(signature, 'base64');
    return version === 'v1' && given.length === expected.length && timingSafeEqual(given, expected);
  });
}

function buildAlert({ type, data }) {
  const subject = String(data?.subject || '');
  const isRequest = REQUEST_SUBJECT.test(subject);
  // Both sites share the Resend account. Mail from Resend's test address is an alert, which
  // must not set off another one, or a request to the owner sent on the second try.
  const site =
    String(data?.from || '').match(/@(flywithderek\.com|radusca\.dev)>?$/i)?.[1].toLowerCase() ||
    (subject.startsWith('New portfolio request') ? 'radusca.dev' : null);
  if (!site || !(type in PROBLEMS)) return null;

  const reference = subject.match(REFERENCE)?.[0];
  const reader = site === 'flywithderek.com' ? 'Derek' : 'tine';
  const base = { kind: `${type}/${site}/${isRequest ? 'request' : 'other'}`, site };

  const problem = `Resend acceptase e-mailul, dar apoi ${PROBLEMS[type]}.`;

  if (!reference) {
    return { ...base, subject: 'Problemă cu un e-mail', lines: [problem, 'Nu ține de o cerere din formular.'] };
  }
  if (type === 'email.complained') {
    return {
      ...base,
      subject: `${isRequest ? 'Cerere marcată' : 'Confirmare marcată'} ca spam: ${reference}`,
      lines: [
        `E-mailul ajunsese la ${isRequest ? reader : 'client'}, dar apoi a fost marcat ca spam.`,
        'Resend nu mai trimite la adresa asta până n-o scoți din Resend > Suppressions.',
      ],
    };
  }
  if (isRequest) {
    return {
      ...base,
      subject: `Cererea n-a ajuns la ${reader}: ${reference}`,
      lines: [problem, 'Caută referința în Resend > Emails, acolo e toată cererea. Vezi și celelalte, pot fi mai multe.'],
    };
  }
  return {
    ...base,
    subject: `Confirmarea n-a ajuns la client: ${reference}`,
    lines: [problem, 'Adresa scrisă de client poate fi greșită. Vezi în cerere dacă a lăsat și un telefon.'],
  };
}

// Resend calls this when an email it had accepted fails later. Off until the webhook from
// RESEND-SETUP.md exists and its signing secret is set.
export async function POST(req) {
  const secret = process.env.RESEND_WEBHOOK_SECRET?.trim();
  if (!secret) return Response.json({ error: 'Not found' }, { status: 404 });

  const body = await req.text();
  if (!isSigned(body, req.headers, secret)) {
    return Response.json({ error: 'Invalid signature' }, { status: 401 });
  }

  const alert = buildAlert(JSON.parse(body));
  if (!alert) return Response.json({ received: true });

  // Bounces to the owner's own mailbox go to every channel, since the alert email may
  // bounce too. An error answer makes Resend call again later, so no retry is needed here.
  const sent = await sendAlert(alert, { everyChannel: alert.kind.endsWith('/radusca.dev/request'), retry: false });
  return sent ? Response.json({ received: true }) : Response.json({ error: 'Alert not sent' }, { status: 503 });
}
