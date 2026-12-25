// Match the credential families in iOS SensitiveContentDetector. Never log a
// match. Stop saving as soon as a value begins, before a whole key is typed.
export function containsDraftCredential(text: string): boolean {
  return (/-----BEGIN/.test(text) && /PRIVATE KEY-----/.test(text))
    || /\b(?:bearer\s+\S|authorization\s*:)/i.test(text)
    || /\b(?:password|passwd|pwd|secret|api_key|apikey|access_key|accesskey|client_secret|private_key|access_token|token)["']?\s*[:=]\s*\S/i.test(text)
    || /\bAKIA[0-9A-Z]{16}/.test(text)
}
