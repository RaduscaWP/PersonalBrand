import { CONTACT_TO_EMAIL } from '@/lib/site';

// Tells the owner at once that something broke. The alerts are in Romanian, the owner's
// language, and hold a request's reference but no visitor details.

// Resend's test address only reaches the Resend account owner. It still works when Resend
// refuses the site's own domain.
const EMAIL_FROM = 'Alerte site-uri <onboarding@resend.dev>';
const TIMEOUT_MS = 5_000;
// A short outage often takes a request's email and the alert about it down together.
const RETRY_AFTER_MS = [0, 20_000, 60_000];
// Previews share the Resend account with the live site, so their alerts are kept apart.
const environment = process.env.VERCEL_ENV || 'local';
const PLACE = environment === 'production' ? '' : ` ${environment}`;
// Resend keeps one email per key for 24 hours, so instances of this function that fail in
// the same hour do not each send one. A different text under a used key gets this error.
const ALREADY_SENT = 'invalid_idempotent_request';

export function describeReason(error) {
  const name = String(error?.name || 'unknown').slice(0, 60);
  const status = error?.statusCode ? ` (${error.statusCode})` : '';
  let hint = '';
  if (name === 'timeout') hint = ' Resend n-a răspuns în 10 secunde. Vezi întâi în Resend > Emails dacă a plecat totuși.';
  else if (/quota/.test(name)) hint = ' Limita de e-mailuri Resend e atinsă, comună cu flywithderek.com.';
  else if (/api_key/.test(name)) hint = ' Verifică RESEND_API_KEY în Vercel.';
  else if (error?.statusCode === 403) hint = ' Vezi dacă radusca.dev mai e Verified în Resend > Domains.';
  return `Motiv: ${name}${status}.${hint}`;
}

function post(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'radusca-dev-alert', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function sendByEmail({ subject, text }, dedupeKey) {
  const response = await post(
    'https://api.resend.com/emails',
    { from: EMAIL_FROM, to: [CONTACT_TO_EMAIL], subject, text },
    {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Idempotency-Key': `alert/radusca.dev/${environment}/${dedupeKey}`,
    },
  );
  if (response.ok) return 'sent';
  const { name } = await response.json();
  return name === ALREADY_SENT ? 'sent' : 'failed';
}

async function sendByTelegram({ subject, text }) {
  const token = process.env.ALERT_TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.ALERT_TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return 'not set';
  const response = await post(`https://api.telegram.org/bot${token}/sendMessage`, {
    chat_id: chatId,
    text: `${subject}\n\n${text}`,
  });
  return response.ok ? 'sent' : 'failed';
}

// Telegram does not depend on Resend, so it covers a bad key, a used-up quota or an outage.
const CHANNELS = { email: sendByEmail, telegram: sendByTelegram };
const alertedHours = new Map();
// Part of the key, because Resend may also remember an attempt that it refused.
let failedAttempts = 0;

// Sends one alert per `kind` and hour, through the first channel that takes it or, with
// `everyChannel`, through all of them. Never throws; resolves to false when none took it.
export async function sendAlert(
  { kind, site = 'radusca.dev', subject, lines },
  { everyChannel = false, retry = true } = {},
) {
  const hour = new Date().toISOString().slice(0, 13);
  if (alertedHours.get(kind) === hour) return true;
  alertedHours.set(kind, hour);

  const message = {
    subject: `[ALERTĂ ${site}${PLACE}] ${subject}`,
    text: [...lines, '', 'Dacă se repetă în aceeași oră, nu mai primești altă alertă de acest fel.'].join('\n'),
  };
  const outcome = {};
  for (const delay of retry ? RETRY_AFTER_MS : [0]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    for (const [name, send] of Object.entries(CHANNELS)) {
      outcome[name] = await send(message, `${kind}/${hour}/${failedAttempts}`).catch(() => 'failed');
      if (outcome[name] === 'sent' && !everyChannel) return true;
    }
    if (Object.values(outcome).includes('sent')) return true;
    failedAttempts += 1;
  }
  alertedHours.delete(kind);
  console.error('Alert not sent:', { kind, ...outcome });
  return false;
}

// Sends a test alert through every channel that is set and says what each one answered.
export async function sendTestAlert() {
  const message = {
    subject: `[ALERTĂ radusca.dev${PLACE}] Test, nu s-a stricat nimic`,
    text: 'Resend a refuzat un e-mail de probă, iar alerta a ajuns la tine.',
  };
  const key = `test/${crypto.randomUUID()}`;
  const outcome = {};
  for (const [name, send] of Object.entries(CHANNELS)) {
    outcome[name] = await send(message, key).catch(() => 'failed');
  }
  return outcome;
}
