// Sends the browser back to the MCP client. A 302 to an app link (claude://) hands
// the URL to the app and leaves the tab on the approval page, so those get a page
// that opens the app and says the tab can close.
import { randomBytes } from 'crypto'

const APP_NAMES: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', cursor: 'Cursor' }

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** A small Paubox page; with `open`, it links to that URL and, unless `auto` is false, sends the browser there. */
export function messagePage(
  status: number,
  title: string,
  lines: string[],
  open?: { url: string; label: string; auto?: boolean },
  headers: Record<string, string> = {},
): Response {
  const nonce = randomBytes(16).toString('base64')
  // `<` is escaped so the URL can't close the script element.
  const script = open && open.auto !== false
    ? `<script nonce="${nonce}">window.location.href = ${JSON.stringify(open.url).replace(/</g, '\\u003c')}</script>`
    : ''
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style nonce="${nonce}">
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #F2F2F2; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; }
    .card { background: #fff; border-radius: 20px; padding: 32px; max-width: 480px; width: 100%; box-shadow: 0 4px 32px rgba(0,0,0,0.10); }
    img { height: 28px; margin-bottom: 20px; }
    h1 { font-size: 20px; color: #111; margin: 0 0 12px; }
    p { font-size: 14px; color: #555; line-height: 1.5; margin: 0 0 8px; }
    a.open { display: inline-block; margin-top: 16px; padding: 10px 20px; border-radius: 8px; background: #0B5FFF; color: #fff; text-decoration: none; font-size: 14px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <img src="/paubox.png" alt="Paubox">
    <h1>${escapeHtml(title)}</h1>
    ${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n    ')}
    ${open ? `<a class="open" href="${escapeHtml(open.url)}">${escapeHtml(open.label)}</a>` : ''}
  </div>
  ${script}
</body>
</html>`
  return new Response(html, {
    status,
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'X-Frame-Options': 'DENY',
    },
  })
}

/** 302 to an http(s) callback, which shows its own page; a hand-off page for Claude's claude:// app link. */
export function redirectToClient(target: URL, client: string | undefined, headers: Record<string, string> = {}): Response {
  if (target.protocol === 'http:' || target.protocol === 'https:') {
    return new Response(null, { status: 302, headers: { ...headers, Location: target.toString() } })
  }
  // Any other scheme would reach window.location.href, so a new one must be added here on purpose.
  if (target.protocol !== 'claude:') {
    return messagePage(400, 'Could not connect to Paubox', ['Return to your app and connect again.'], undefined, headers)
  }
  const app = (client && APP_NAMES[client]) || 'your app'
  const error = target.searchParams.get('error')
  const detail = target.searchParams.get('error_description')
  const title = !error ? 'Connected to Paubox' : error === 'access_denied' ? 'Connection canceled' : 'Could not connect to Paubox'
  return messagePage(
    200,
    title,
    [...(detail ? [detail] : []), `Return to ${app} to continue. You can close this tab.`],
    { url: target.toString(), label: `Open ${app}` },
    headers,
  )
}
