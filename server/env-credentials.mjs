// Credentials from environment variables, for cloud or scheduled runs and for developers who
// set their own OAuth app. The free edition replaces this file with one that reads nothing.

// The output of `inbox-hub export` in the INBOX_HUB_ACCOUNTS secret (base64 or raw JSON).
export function envAccounts() {
  const value = process.env.INBOX_HUB_ACCOUNTS;
  if (!value) return null;
  const text = value.trim().startsWith('{') ? value : Buffer.from(value, 'base64').toString('utf8');
  return JSON.parse(text);
}

export function envGoogleClient() {
  const clientId = process.env.INBOX_HUB_GOOGLE_CLIENT_ID;
  return clientId ? { clientId, clientSecret: process.env.INBOX_HUB_GOOGLE_CLIENT_SECRET } : null;
}

export function envMicrosoftClient() {
  const clientId = process.env.INBOX_HUB_MICROSOFT_CLIENT_ID;
  return clientId ? { clientId } : null;
}
