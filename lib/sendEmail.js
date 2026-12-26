import { Resend } from 'resend';

const SEND_TIMEOUT_MS = 10_000;

// Returns null when Resend accepted the message, otherwise the reason it did not.
export async function sendEmail(message) {
  if (!process.env.RESEND_API_KEY) return { name: 'missing_api_key', message: 'No Resend key is set' };

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, SEND_TIMEOUT_MS, { error: { name: 'timeout', message: 'Resend did not answer in time' } });
  });
  try {
    const { error } = await Promise.race([new Resend(process.env.RESEND_API_KEY).emails.send(message), timeout]);
    return error || null;
  } catch (error) {
    return error;
  } finally {
    clearTimeout(timer);
  }
}
