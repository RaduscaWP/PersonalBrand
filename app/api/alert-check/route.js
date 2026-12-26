import { sendEmail } from '@/lib/sendEmail';
import { CONTACT_TO_EMAIL } from '@/lib/site';
import { sendTestAlert } from '@/lib/siteAlerts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Proves that a refused email ends in an alert, writing only to the owner. Like the storage
// check, it answers only on the deployment's own address, behind the Vercel login.
export async function GET(req) {
  if (!process.env.VERCEL_URL || req.headers.get('host') !== process.env.VERCEL_URL) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  // This sender's domain is not verified, so Resend refuses the message. If it ever were
  // accepted, it would only reach the owner.
  const refusal = await sendEmail({
    from: 'Alert check <test@alert-check.radusca.dev>',
    to: CONTACT_TO_EMAIL,
    subject: '[TEST] Alert check, please ignore',
    text: 'Test message of the failure alerts.',
  });
  if (!refusal) return Response.json({ refused: false }, { status: 503 });

  return Response.json({
    refused: true,
    reason: { name: refusal.name, statusCode: refusal.statusCode },
    alert: await sendTestAlert(),
  });
}
