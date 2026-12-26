# Resend Email Setup: Contact Form

Every valid contact submission sends **two** emails from `hello@radusca.dev`:

1. **Owner notification** to `CONTACT_TO_EMAIL` ("New portfolio request").
2. **Client confirmation** to the visitor ("Request received").

Both are built in [`lib/contactEmails.js`](lib/contactEmails.js) and sent from
[`app/api/contact/route.js`](app/api/contact/route.js). The mailbox does not need to
exist: replies go to `CONTACT_TO_EMAIL`, or to the visitor for the owner notification.

## Domain

`radusca.dev` must show **Verified** in Resend → Domains. Its three records are in
Vercel → Domains → radusca.dev → DNS Records:

| Type | Name                | Purpose |
|------|---------------------|---------|
| TXT  | `resend._domainkey` | DKIM    |
| MX   | `send`              | SPF     |
| TXT  | `send`              | SPF     |

While the domain is not verified, Resend refuses `hello@radusca.dev`. The owner
notification then goes out from Resend's test address `onboarding@resend.dev`, which
only reaches the Resend account owner, and the visitor gets no confirmation.

## Environment variables

Set in Vercel → Project → Settings → Environment Variables. A change needs a new
deployment.

| Variable             | Value                                                          |
|----------------------|----------------------------------------------------------------|
| `RESEND_API_KEY`     | Resend API key                                                 |
| `CONTACT_TO_EMAIL`   | Owner inbox. Must be the Resend account's address for the fallback above |
| `CONTACT_FROM_EMAIL` | Optional, another address on a verified domain                 |
| `CONTACT_FROM_NAME`  | Optional, defaults to `Radu Portfolio`                         |
| `BLOB_STORE_ID`      | Added by Vercel when the Blob store below is connected         |
| `RESEND_WEBHOOK_SECRET` | Optional, turns on the bounce alerts below                  |
| `ALERT_TELEGRAM_BOT_TOKEN`, `ALERT_TELEGRAM_CHAT_ID` | Optional, the second alert channel below |

## Requests whose email failed

When the owner notification is refused from both addresses, the request is saved in a
**private** Vercel Blob store as `undelivered/<reference>.json` and deleted
automatically after about 30 days. The visitor is told that it is saved and gets the
address to write to. The runtime log holds the reference, `saved: true` and Resend's
reason, with email addresses removed.

Create the store once: Vercel → `personal-brand` → Storage → Create Storage → Blob →
access **Private**, connected to Production and Preview. Then redeploy. Without the
store nothing is saved, and the line about it under the form stays hidden.

Read saved requests in Vercel → `personal-brand` → Storage → the store → Browser.

`GET /api/storage-check` writes a small file, reads it back and answers
`{"storage":"ok","undelivered":0}`. It answers only on the deployment's own generated
address, which is behind the Vercel login, and returns no request details.

## Failure alerts

[`lib/siteAlerts.js`](lib/siteAlerts.js) writes to `CONTACT_TO_EMAIL` within seconds, in
Romanian and with the reference only, when a request is not emailed (with the place where
it is saved, or a warning that it is not), when the site's address is refused and the test
address is used, when a confirmation is refused, when the daily cap on confirmations is
reached and when the route crashes. Each kind of problem sends one alert an hour, so an
alert can stand for several requests.

The alert goes out from `onboarding@resend.dev`, which works while the domain is refused,
and is tried three times within about 90 seconds. `CONTACT_TO_EMAIL` must be the Resend
account's address, or Resend refuses it. It needs Resend itself: with a bad key, a used-up
quota or a longer outage, only Telegram gets through. To add Telegram, create a bot with @BotFather, write to it once, and set its token
and your chat id in the two variables above.

`GET /api/alert-check` has Resend refuse a test message and sends a test alert to the
owner. It shows what each channel answered; look in the inbox to see that the email came. It
answers only on the deployment's own generated address, like the storage check.

### Bounces after Resend accepted the email

`POST /api/email-events` turns Resend's webhook into the same alerts. The Resend account is
shared with flywithderek.com and its free plan has one webhook, so this one covers both
sites. Without the secret the route answers 404.

1. Resend → Webhooks → Add Webhook, address `https://www.radusca.dev/api/email-events`.
2. Events: `email.bounced`, `email.complained`, `email.failed`, `email.suppressed`.
3. Copy the signing secret into `RESEND_WEBHOOK_SECRET` in Vercel, for Production, and
   redeploy.
4. Send an email from `hello@radusca.dev` to `bounced@resend.dev`, Resend's test address
   for bounces, and wait for the alert "Problemă cu un e-mail". A second test in the same hour
   sends none.

## Local smoke test

```powershell
# Terminal 1
$env:CONTACT_RATE_LIMIT_MAX = '3'; npm run dev

# Terminal 2
$env:CONTACT_RATE_LIMIT_MAX = '3'; node scripts/smoke-contact.mjs
```

The valid-request cases send real emails to the owner inbox. See
[`scripts/smoke-contact.mjs`](scripts/smoke-contact.mjs).
