const configuredSiteUrl = process.env.SITE_URL || process.env.NEXT_PUBLIC_SITE_URL;

export const SITE_URL = (configuredSiteUrl || 'https://www.radusca.dev').replace(/\/$/, '');

export const CONTACT_TO_EMAIL = process.env.CONTACT_TO_EMAIL || 'grozavradustefan@gmail.com';
