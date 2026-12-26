import { createHash, randomBytes } from 'crypto';
import { after } from 'next/server';
import {
  buildClientConfirmationEmail,
  buildOwnerNotificationEmail,
} from '@/lib/contactEmails';
import { heroServiceDomains, heroServices } from '@/data/heroServices';
import { services } from '@/data/services';
import { sendEmail } from '@/lib/sendEmail';
import { CONTACT_TO_EMAIL, SITE_URL } from '@/lib/site';
import { describeReason, sendAlert } from '@/lib/siteAlerts';
import { saveUndelivered } from '@/lib/undeliveredRequests';

export const runtime = 'nodejs';

const TEST_SENDER = 'onboarding@resend.dev';
const configuredSender = (process.env.CONTACT_FROM_EMAIL || '').trim();
// Resend's test address only reaches the Resend account owner, so it is never the main sender.
const CONTACT_FROM_EMAIL = configuredSender && configuredSender.toLowerCase() !== TEST_SENDER
  ? configuredSender
  : 'hello@radusca.dev';
const CONTACT_FROM_NAME = process.env.CONTACT_FROM_NAME || 'Radu Portfolio';
// Resend's free plan allows 100 emails a day. A cap on confirmations keeps a flood of
// fake requests from using up the emails to the owner.
const CONFIRMATIONS_PER_DAY = 20;
const RATE_LIMIT_MAX = Math.max(1, Number(process.env.CONTACT_RATE_LIMIT_MAX) || 5);
const RATE_LIMIT_WINDOW_SECONDS = Math.max(30, Number(process.env.CONTACT_RATE_LIMIT_WINDOW_SECONDS) || 3600);
const MAX_BODY_LENGTH = 8000;
const UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const RATE_LIMIT_KEY_PREFIX = 'portfolio:contact';

const EMAIL_PATTERN = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const SOURCE_VALUES = new Set(['hero', 'contact']);
const SERVICE_OPTIONS = new Map([
  ['General Inquiry', 'General Inquiry'],
  ...services
    .filter((service) => service.availability === 'now')
    .flatMap((service) => [
      [service.id, service.title],
      [service.title, service.title],
    ]),
  ...heroServices.flatMap((service) => [
    [service.id, service.label],
    [service.label, service.label],
  ]),
]);
const DOMAIN_OPTIONS = new Map(
  heroServiceDomains.flatMap((domain) => [
    [domain.id, domain.label],
    [domain.label, domain.label],
  ]),
);
const BUDGET_VALUES = new Set([
  '',
  'Not sure yet',
  '$300-500',
  '$500-1000',
  '$1000-2000',
  '$2000+',
  '$300-700',
  '$700-1200',
  '$1200-2500',
  '$2500+',
  ...heroServices.flatMap((service) => service.budgets || []),
]);
const TIMELINE_VALUES = new Set([
  '',
  'ASAP',
  '1-2 weeks',
  '2-4 weeks',
  'Flexible',
  ...heroServices.flatMap((service) => service.timelines || []),
]);
const store = globalThis.__portfolioContactRateStore || new Map();
globalThis.__portfolioContactRateStore = store;

function cleanText(value, maxLength) {
  // The form only sends plain values. An object here comes from a hand-made request.
  return String((typeof value === 'object' ? '' : value) ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()
    .slice(0, maxLength);
}

function cleanLine(value, maxLength) {
  return cleanText(value, maxLength).replace(/\s+/g, ' ');
}

function normalizeOption(value, options) {
  const exact = options.get(value);
  if (exact) return exact;

  const normalized = String(value || '').trim().toLowerCase();
  for (const [key, label] of options.entries()) {
    if (String(key).toLowerCase() === normalized) return label;
  }

  return '';
}

function makeReference(now = new Date()) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = Array.from(randomBytes(6), (byte) => alphabet[byte % alphabet.length]).join('');
  const date = now.toISOString().slice(0, 10).replaceAll('-', '');
  return `RD-${date}-${code}`;
}

function normalizeRequest(body) {
  const name = cleanLine(body.name, 90);
  const email = cleanLine(body.email, 254).toLowerCase();
  const rawProjectType = cleanLine(body.projectType, 90);
  const projectType = normalizeOption(rawProjectType, SERVICE_OPTIONS);
  const rawDomain = cleanLine(body.domain || body.projectDomain, 90);

  const description = cleanText(body.description, 2400);

  if (!name || name.length < 2) return { error: 'Enter your name.' };
  if (!email) return { error: 'Email required' };
  if (!EMAIL_PATTERN.test(email)) return { error: 'Enter a valid email address.' };
  if (!rawProjectType) return { error: 'Service required' };
  if (!projectType) return { error: 'Service option is invalid.' };
  if (description.length < 20) return { error: 'Add more project detail before sending.' };

  const source = cleanLine(body.source, 30);

  return {
    value: {
      name,
      email,
      projectType,
      domain: normalizeOption(rawDomain, DOMAIN_OPTIONS),
      budget: cleanLine(body.budget, 70),
      timeline: cleanLine(body.timeline, 70),
      description,
      source: SOURCE_VALUES.has(source) ? source : 'unknown',
    },
  };
}

function cleanSubject(value) {
  return cleanLine(value, 90);
}

function normalizeOrigin(value) {
  if (!value) return '';
  try {
    return new URL(value).origin;
  } catch {
    return String(value).replace(/\/$/, '');
  }
}

function getAllowedOrigins() {
  const configured = (process.env.CONTACT_ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => normalizeOrigin(origin.trim()))
    .filter(Boolean);

  const devOrigins = process.env.NODE_ENV === 'production' ? [] : [
    'http://localhost:3000',
    'http://localhost:3055',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3055',
  ];

  return new Set([
    normalizeOrigin(SITE_URL),
    ...devOrigins,
    ...configured,
  ].filter(Boolean));
}

function getRequestHost(req) {
  return (req.headers.get('x-forwarded-host') || req.headers.get('host') || '').trim().toLowerCase();
}

function isSameOriginRequest(req, origin) {
  const host = getRequestHost(req);
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function isOriginAllowed(req) {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  if (getAllowedOrigins().has(normalizeOrigin(origin))) return true;
  // Always allow genuine same-origin requests (Origin host === the host the
  // request actually arrived on). This lets the form work on any custom or
  // preview domain attached to the deployment (e.g. radusca.dev, www.*, and
  // *.vercel.app previews) without per-domain config, while still rejecting
  // cross-origin/CSRF requests from other sites.
  return isSameOriginRequest(req, origin);
}

function getClientIp(req) {
  const forwarded = req.headers.get('x-forwarded-for') || '';
  return forwarded.split(',')[0].trim() || req.headers.get('x-real-ip') || 'unknown';
}

function hasDurableRateLimit() {
  return Boolean(UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN);
}

function hashRateLimitKey(key) {
  return createHash('sha256').update(key).digest('hex');
}

function checkMemoryRateLimit(key, max = RATE_LIMIT_MAX, windowSeconds = RATE_LIMIT_WINDOW_SECONDS) {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const existing = store.get(key);

  if (!existing || existing.resetAt <= now) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return { limited: false };
  }

  existing.count += 1;

  if (existing.count > max) {
    return {
      limited: true,
      retryAfter: Math.ceil((existing.resetAt - now) / 1000),
    };
  }

  return { limited: false };
}

async function checkDurableRateLimit(key) {
  const redisKey = `${RATE_LIMIT_KEY_PREFIX}:${hashRateLimitKey(key)}`;
  const script = [
    'local current = redis.call("INCR", KEYS[1])',
    'if current == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end',
    'local ttl = redis.call("TTL", KEYS[1])',
    'return { current, ttl }',
  ].join('\n');

  const response = await fetch(UPSTASH_REDIS_REST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(['EVAL', script, 1, redisKey, String(RATE_LIMIT_WINDOW_SECONDS)]),
    signal: AbortSignal.timeout(3_000),
  });

  if (!response.ok) {
    throw new Error(`Rate limiter unavailable: ${response.status}`);
  }

  const payload = await response.json();
  const [count, ttl] = Array.isArray(payload?.result) ? payload.result : [];
  const resolvedCount = Number(count);

  if (!Number.isFinite(resolvedCount)) {
    throw new Error('Rate limiter returned an invalid response');
  }

  return {
    limited: resolvedCount > RATE_LIMIT_MAX,
    retryAfter: Math.max(1, Number(ttl) || RATE_LIMIT_WINDOW_SECONDS),
  };
}

async function checkRateLimit(key) {
  if (hasDurableRateLimit()) {
    try {
      return await checkDurableRateLimit(key);
    } catch (error) {
      logServerError('Contact rate limiter fallback', error);
    }
  }

  return checkMemoryRateLimit(key);
}

function pruneRateStore() {
  const now = Date.now();
  for (const [key, value] of store.entries()) {
    if (value.resetAt <= now) store.delete(key);
  }
}

function formatSender(address) {
  return `${CONTACT_FROM_NAME} <${address}>`;
}

// Resend's test address still reaches the account owner when the site's own domain is
// refused, so it is the second try. `refusal` is why the first one failed.
async function notifyOwner(message) {
  let refusal = null;
  for (const sender of [CONTACT_FROM_EMAIL, TEST_SENDER]) {
    const error = await sendEmail({ ...message, from: formatSender(sender) });
    if (!error) return { delivered: true, refusal };
    logServerError(`Owner notification refused from ${sender}`, error);
    refusal ||= error;
  }
  return { delivered: false, refusal };
}

// Runs after the response, so the visitor never waits for it.
function alertOwner(kind, subject, lines, reason) {
  after(() => sendAlert({ kind, subject, lines: [...lines, describeReason(reason)] }));
}

function isBodyTooLarge(req) {
  const contentLength = Number(req.headers.get('content-length') || 0);
  return Number.isFinite(contentLength) && contentLength > MAX_BODY_LENGTH;
}

function logServerError(label, error) {
  console.error(label, {
    name: String(error?.name || 'Error').slice(0, 80),
    message: String(error?.message || 'Unknown server error')
      .replace(/[^\s@(<]+@[^\s@)>]+/g, '[email]')
      .replace(/\bre_\w+/g, '[key]')
      .slice(0, 180),
  });
}

export async function POST(req) {
  try {
    let body;

    if (!isOriginAllowed(req)) {
      return Response.json({ error: 'Request origin is not allowed.' }, { status: 403 });
    }

    const contentType = req.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return Response.json({ error: 'Content-Type must be application/json.' }, { status: 415 });
    }

    if (isBodyTooLarge(req)) {
      return Response.json({ error: 'Request body is too large.' }, { status: 413 });
    }

    try {
      const rawBody = await req.text();
      if (rawBody.length > MAX_BODY_LENGTH) {
        return Response.json({ error: 'Request body is too large.' }, { status: 413 });
      }
      body = JSON.parse(rawBody);
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }

    if (cleanLine(body?.companyUrl, 200)) {
      return Response.json({
        success: true,
        reference: null,
        ownerDelivered: false,
        clientDelivered: false,
        warning: 'Request ignored.',
      });
    }

    const normalized = normalizeRequest(body && typeof body === 'object' ? body : {});
    if (normalized.error) {
      return Response.json({ error: normalized.error }, { status: 400 });
    }

    if (!BUDGET_VALUES.has(normalized.value.budget)) {
      return Response.json({ error: 'Budget option is invalid.' }, { status: 400 });
    }

    if (!TIMELINE_VALUES.has(normalized.value.timeline)) {
      return Response.json({ error: 'Timeline option is invalid.' }, { status: 400 });
    }

    pruneRateStore();
    const ipLimit = await checkRateLimit(`ip:${getClientIp(req)}`);
    const emailLimit = await checkRateLimit(`email:${normalized.value.email.replace(/\+[^@]*@/, '@')}`);
    if (ipLimit.limited || emailLimit.limited) {
      return Response.json(
        { error: 'Too many requests. Please try again later.' },
        {
          status: 429,
          headers: {
            'Retry-After': String(ipLimit.retryAfter || emailLimit.retryAfter || RATE_LIMIT_WINDOW_SECONDS),
          },
        }
      );
    }

    const reference = makeReference();
    const submittedAt = new Date().toISOString();
    const request = {
      ...normalized.value,
      reference,
      submittedAt,
      replyEmail: CONTACT_TO_EMAIL,
      siteUrl: SITE_URL,
    };

    const ownerEmail = buildOwnerNotificationEmail(request);
    const service = cleanSubject(request.projectType);

    const owner = await notifyOwner({
      to: CONTACT_TO_EMAIL,
      reply_to: request.email,
      subject: `New portfolio request: ${service} - ${reference}`,
      html: ownerEmail.html,
      text: ownerEmail.text,
      tags: [
        { name: 'type', value: 'owner_notification' },
        { name: 'source', value: request.source },
        { name: 'reference', value: reference },
      ],
    });

    if (!owner.delivered) {
      const saved = await saveUndelivered({ reference, submittedAt, ...normalized.value });
      console.error('Contact request not emailed:', { reference, saved });
      if (saved) {
        alertOwner('request-saved', `Cerere netrimisă: ${reference}`, [
          'Resend n-a confirmat e-mailul cu cererea, deci s-ar putea să n-o ai în Gmail.',
          'E salvată circa 30 de zile: Vercel > personal-brand > Storage > Browser, folderul undelivered.',
          'Citește-le pe toate de acolo, pot fi mai multe.',
        ], owner.refusal);
      } else {
        alertOwner('request-lost', `Cerere netrimisă și nesalvată: ${reference}`, [
          'Resend n-a confirmat e-mailul cu cererea, iar salvarea în Vercel Blob n-a mers.',
          'Caută erorile din ultima oră în Resend > Logs, pot fi mai multe cereri. Ce nu e acolo nu se mai poate recupera.',
        ], owner.refusal);
      }
      return Response.json(
        {
          error: saved
            ? `Your request is saved, but I could not confirm that the email reached me. If it is urgent, write to me at ${CONTACT_TO_EMAIL}. Reference: ${reference}.`
            : `Your request could not be sent right now. Please try again in a few minutes or write to me at ${CONTACT_TO_EMAIL}.`,
        },
        { status: 503 }
      );
    }

    const clientEmail = buildClientConfirmationEmail(request);
    const confirmations = checkMemoryRateLimit('confirmations', CONFIRMATIONS_PER_DAY, 24 * 60 * 60);
    const clientError = confirmations.limited ? new Error('Daily cap on confirmations reached') : await sendEmail({
      from: formatSender(CONTACT_FROM_EMAIL),
      to: request.email,
      reply_to: CONTACT_TO_EMAIL,
      subject: `Request received - ${reference}`,
      html: clientEmail.html,
      text: clientEmail.text,
      tags: [
        { name: 'type', value: 'client_confirmation' },
        { name: 'source', value: request.source },
        { name: 'reference', value: reference },
      ],
    });

    if (clientError) {
      logServerError(`Client confirmation failed for ${reference}, owner notification was delivered`, clientError);
    }
    if (confirmations.limited) {
      after(() => sendAlert({
        kind: 'confirmation-cap',
        subject: `Limita de ${CONFIRMATIONS_PER_DAY} de confirmări pe zi e atinsă`,
        lines: ['Cererile ajung la tine, dar clienții nu mai primesc confirmarea. Vezi dacă cineva abuzează de formular.'],
      }));
    }
    if (owner.refusal) {
      alertOwner('sender', `Adresa ${CONTACT_FROM_EMAIL} n-a mers: ${reference}`, [
        `Cererea a plecat spre tine de pe ${TEST_SENDER}.`,
        clientError ? 'Clientul n-a primit confirmarea.' : 'Confirmarea către client a plecat.',
      ], owner.refusal);
    } else if (clientError && !confirmations.limited) {
      alertOwner('confirmation', `Clientul n-a primit confirmarea: ${reference}`, [
        'E-mailul cu cererea a plecat spre tine. A picat doar confirmarea către client.',
      ], clientError);
    }

    return Response.json({
      success: true,
      reference,
      ownerDelivered: true,
      clientDelivered: !clientError,
      ...(clientError
        ? { warning: 'Your request was received, but the confirmation email could not be delivered.' }
        : {}),
    });
  } catch (err) {
    logServerError('Contact email delivery failed', err);
    alertOwner('crash', 'Formularul a dat eroare', [
      'Codul din /api/contact s-a oprit cu o eroare, iar cererea clientului poate fi pierdută.',
      'Detalii: Vercel > personal-brand > Logs.',
    ], err);
    return Response.json({ error: 'Failed to send' }, { status: 500 });
  }
}
