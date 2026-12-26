import { checkStorage } from '@/lib/undeliveredRequests';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Tells whether a request can be saved when its email fails, and how many are saved now.
// Each check uses part of the free Blob quota, so it answers only on the deployment's own
// address, which Vercel keeps behind the account's login. It returns no request details.
export async function GET(req) {
  if (!process.env.VERCEL_URL || req.headers.get('host') !== process.env.VERCEL_URL) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  const result = await checkStorage();
  return Response.json(result, { status: result.storage === 'ok' ? 200 : 503 });
}
