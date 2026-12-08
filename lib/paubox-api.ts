// Base of every Paubox API the hosted server calls. A base, not a host:
// pauboxlab serves the Email API under a path prefix (/emailapi/v1/email).
export const PAUBOX_API_BASE_URL = (process.env.PAUBOX_API_BASE_URL || 'https://api.paubox.com').replace(/\/+$/, '')
