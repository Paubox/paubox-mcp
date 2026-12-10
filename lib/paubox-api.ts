// Base of every Paubox API the hosted server calls. A base, not a host:
// pauboxlab serves the Email API under a path prefix (/emailapi/v1/email).
const DEFAULT_BASE = 'https://api.paubox.com'

// Throws on a malformed value: every request carries a Bearer key, and a base
// axios can't reach would make the authorize page's key check soft-pass.
export function parseApiBase(raw: string | undefined): string {
  let url: URL
  try {
    url = new URL(raw || DEFAULT_BASE)
  } catch {
    throw new Error(`PAUBOX_API_BASE_URL is not a URL: ${raw}`)
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  const secure = url.protocol === 'https:' || (local && url.protocol === 'http:')
  if (!secure || url.search || url.hash) {
    throw new Error(`PAUBOX_API_BASE_URL must be an https URL with no query or fragment: ${raw}`)
  }
  return url.toString().replace(/\/+$/, '')
}

export const PAUBOX_API_BASE_URL = parseApiBase(process.env.PAUBOX_API_BASE_URL)
