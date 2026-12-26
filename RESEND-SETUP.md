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

## Local smoke test

```powershell
# Terminal 1
$env:CONTACT_RATE_LIMIT_MAX = '3'; npm run dev

# Terminal 2
$env:CONTACT_RATE_LIMIT_MAX = '3'; node scripts/smoke-contact.mjs
```

The valid-request cases send real emails to the owner inbox. See
[`scripts/smoke-contact.mjs`](scripts/smoke-contact.mjs).
