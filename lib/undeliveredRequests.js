import { randomUUID } from 'crypto';
import { del, get, list, put } from '@vercel/blob';

const FOLDER = 'undelivered/';
const KEEP_DAYS = 30;
const TIMEOUT_MS = 8_000;

export function canSaveRequests() {
  return Boolean(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN);
}

// Keeps a contact request whose email was not accepted, so it can still be answered.
// Needs the private Blob store from RESEND-SETUP.md. Returns false when nothing was saved.
export async function saveUndelivered(request) {
  if (!canSaveRequests()) return false;

  try {
    await put(`${FOLDER}${request.reference}.json`, JSON.stringify(request, null, 2), {
      access: 'private',
      contentType: 'application/json',
      ttlDays: KEEP_DAYS,
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return true;
  } catch (error) {
    console.error('Undelivered request not saved:', { reference: request.reference, name: error?.name });
    return false;
  }
}

// Writes a small file, reads it back and counts the saved requests.
export async function checkStorage() {
  if (!canSaveRequests()) return { storage: 'not connected' };

  const probe = `storage-check/${randomUUID()}.txt`;
  const abortSignal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    await put(probe, 'saved', { access: 'private', ttlDays: 1, abortSignal });
    const file = await get(probe, { access: 'private', useCache: false, abortSignal });
    const text = file?.stream ? await new Response(file.stream).text() : '';
    await del(probe, { abortSignal });
    if (text !== 'saved') return { storage: 'not saving' };

    const { blobs } = await list({ prefix: FOLDER, abortSignal });
    return { storage: 'ok', undelivered: blobs.length };
  } catch (error) {
    console.error('Storage check failed:', { name: error?.name });
    return { storage: 'not saving' };
  }
}
