// Helpers shared by send_secure_email and schedule_email for turning the
// caller's plain-text `message` into a safe HTML alternative, and for
// validating the optional `attachments` array before it goes to the Email API.
//
// `src/email-body.ts` is the stdio server's copy of this module, since
// `tsconfig.stdio.json` scopes stdio to `src/` and forbids importing from
// `lib/`. Keep the two in sync.

// What the Email API receives: every attachment is inline base64.
export interface EmailAttachment {
  /** Filename shown to the recipient, e.g. "report.pdf". */
  fileName: string
  /** MIME type, e.g. "application/pdf". */
  contentType: string
  /** Base64-encoded file bytes. */
  content: string
}

// What the MCP tools accept: inline base64 OR an https URL the server fetches.
// URL attachments exist because an LLM client cannot carry more than a few KB
// of base64 through a tool call; anything real (a PDF report) has to be pulled
// server-side.
export interface EmailAttachmentInput {
  /** Required for inline content; for a URL it defaults to the URL's last path segment. */
  fileName?: string
  /** Required for inline content; for a URL it defaults to the response Content-Type. */
  contentType?: string
  /** Base64-encoded file bytes. Exactly one of content / url must be set. */
  content?: string
  /** https URL to download the file from. Exactly one of content / url must be set. */
  url?: string
}

// The Email API accepts the whole message as one JSON document, so the cap
// is on the decoded bytes across all attachments. 25 MB matches the
// conventional mailbox limit; the API itself may enforce something lower.
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

const MIME_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i
const BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/

// Rough decoded size from base64 length, without allocating a Buffer.
function decodedLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((base64.length * 3) / 4) - padding
}

function validateFileName(raw: string | undefined, label: string): string {
  const fileName = (raw ?? '').trim()
  if (fileName.length === 0) throw new Error(`${label}.fileName is required.`)
  if (/[/\\]/.test(fileName)) {
    throw new Error(`${label}.fileName must be a bare filename, not a path.`)
  }
  return fileName
}

function validateContentType(raw: string | undefined, label: string): string {
  const contentType = (raw ?? '').trim()
  if (!MIME_REGEX.test(contentType)) {
    throw new Error(`${label}.contentType must be a MIME type such as application/pdf.`)
  }
  return contentType
}

function tooLarge(): Error {
  return new Error(
    `Attachments exceed the ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB total limit.`,
  )
}

// Validates and normalizes INLINE attachments (content given as base64).
// Rejects url-form attachments; use resolveAttachments() when those may be
// present. Throws a caller-facing Error on the first problem so the tool can
// surface it verbatim.
export function normalizeAttachments(
  attachments: EmailAttachmentInput[] | undefined,
): EmailAttachment[] {
  if (!attachments || attachments.length === 0) return []
  let total = 0
  return attachments.map((raw, index) => {
    const label = `attachments[${index}]`
    if (raw.url !== undefined && raw.url !== '') {
      throw new Error(`${label}.url is only supported via resolveAttachments().`)
    }
    const fileName = validateFileName(raw.fileName, label)
    const contentType = validateContentType(raw.contentType, label)
    // Strip whitespace/newlines that base64 encoders commonly insert.
    const content = (raw.content ?? '').replace(/\s+/g, '')

    if (content.length === 0) throw new Error(`${label}.content is required.`)
    if (content.length % 4 !== 0 || !BASE64_REGEX.test(content)) {
      throw new Error(`${label}.content must be base64-encoded.`)
    }
    total += decodedLength(content)
    if (total > MAX_ATTACHMENT_BYTES) throw tooLarge()
    return { fileName, contentType, content }
  })
}

// ---------------------------------------------------------------------------
// URL attachments
// ---------------------------------------------------------------------------

export const ATTACHMENT_FETCH_TIMEOUT_MS = 20000
export const ATTACHMENT_MAX_REDIRECTS = 3

// Injected so tests (and callers with their own policies) can swap them out.
export interface AttachmentFetchDeps {
  fetch?: typeof fetch
  /** Resolve a hostname to its IP addresses; defaults to dns.lookup(all). */
  lookup?: (hostname: string) => Promise<string[]>
}

// Private, loopback, link-local, CGNAT and metadata ranges. The server runs
// inside the VPC, so a caller-supplied URL must never reach anything that is
// not a public host (classic SSRF).
function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true
  const [a, b] = parts
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  )
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase()
  if (lower === '::' || lower === '::1') return true
  if (/^fe[89ab]/.test(lower)) return true
  if (/^f[cd]/.test(lower)) return true
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isPrivateIPv4(mapped[1])
  return false
}

export function isPrivateAddress(ip: string): boolean {
  return ip.includes(':') ? isPrivateIPv6(ip) : isPrivateIPv4(ip)
}

async function defaultLookup(hostname: string): Promise<string[]> {
  const dns = await import('node:dns/promises')
  const records = await dns.lookup(hostname, { all: true })
  return records.map((r) => r.address)
}

// Validates that a URL is https and resolves only to public addresses.
async function assertFetchableUrl(
  raw: string,
  label: string,
  lookup: (h: string) => Promise<string[]>,
): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${label}.url is not a valid URL.`)
  }
  if (url.protocol !== 'https:') throw new Error(`${label}.url must use https.`)
  if (url.username || url.password) throw new Error(`${label}.url must not contain credentials.`)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new Error(`${label}.url must point to a public host.`)
  }
  let addresses: string[]
  try {
    addresses = await lookup(host)
  } catch {
    throw new Error(`${label}.url host could not be resolved.`)
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new Error(`${label}.url must point to a public host.`)
  }
  return url
}

function fileNameFromUrl(url: URL): string {
  const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '')
  return last.length > 0 && !/[/\\]/.test(last) ? last : ''
}

// Downloads one url-form attachment and returns it inline. Follows up to
// ATTACHMENT_MAX_REDIRECTS redirects, re-validating each hop, enforces a
// timeout and the byte budget passed in, and uses the response Content-Type
// when the caller did not supply one.
async function fetchAttachment(
  raw: EmailAttachmentInput,
  label: string,
  budget: number,
  deps: Required<AttachmentFetchDeps>,
): Promise<EmailAttachment> {
  let url = await assertFetchableUrl(raw.url ?? '', label, deps.lookup)
  const fileName = validateFileName(raw.fileName || fileNameFromUrl(url), label)

  let response: Response | undefined
  for (let hop = 0; hop <= ATTACHMENT_MAX_REDIRECTS; hop++) {
    response = await deps.fetch(url.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: '*/*', 'User-Agent': 'paubox-mcp/attachment-fetch' },
      signal: AbortSignal.timeout(ATTACHMENT_FETCH_TIMEOUT_MS),
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error(`${label}.url redirected without a Location header.`)
      if (hop === ATTACHMENT_MAX_REDIRECTS) throw new Error(`${label}.url redirected too many times.`)
      url = await assertFetchableUrl(new URL(location, url).toString(), label, deps.lookup)
      continue
    }
    break
  }
  if (!response || !response.ok) {
    throw new Error(`${label}.url could not be fetched (HTTP ${response?.status ?? 'error'}).`)
  }

  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > budget) throw tooLarge()

  // Stream so an unbounded body cannot exhaust memory before we notice.
  const chunks: Uint8Array[] = []
  let received = 0
  if (response.body) {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > budget) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
  } else {
    const buf = new Uint8Array(await response.arrayBuffer())
    received = buf.byteLength
    if (received > budget) throw tooLarge()
    chunks.push(buf)
  }
  if (received === 0) throw new Error(`${label}.url returned an empty body.`)

  const headerType = (response.headers.get('content-type') ?? '').split(';')[0].trim()
  const contentType = validateContentType(
    raw.contentType && raw.contentType.trim() ? raw.contentType : headerType || 'application/octet-stream',
    label,
  )
  return { fileName, contentType, content: Buffer.concat(chunks).toString('base64') }
}

// Resolves a mixed list of inline and url-form attachments into the inline
// form the Email API expects, enforcing one shared byte budget across both.
export async function resolveAttachments(
  attachments: EmailAttachmentInput[] | undefined,
  deps: AttachmentFetchDeps = {},
): Promise<EmailAttachment[]> {
  if (!attachments || attachments.length === 0) return []
  const resolved: Required<AttachmentFetchDeps> = {
    fetch: deps.fetch ?? fetch,
    lookup: deps.lookup ?? defaultLookup,
  }
  const out: EmailAttachment[] = []
  let total = 0
  for (let index = 0; index < attachments.length; index++) {
    const raw = attachments[index]
    const label = `attachments[${index}]`
    const hasContent = typeof raw.content === 'string' && raw.content.trim().length > 0
    const hasUrl = typeof raw.url === 'string' && raw.url.trim().length > 0
    if (hasContent === hasUrl) {
      throw new Error(`${label} must have exactly one of content or url.`)
    }
    const item = hasContent
      ? normalizeAttachments([{ ...raw, url: undefined }])[0]
      : await fetchAttachment(raw, label, MAX_ATTACHMENT_BYTES - total, resolved)
    total += decodedLength(item.content)
    if (total > MAX_ATTACHMENT_BYTES) throw tooLarge()
    out.push(item)
  }
  return out
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch])
}

// Matches http(s) URLs so they become clickable in the HTML part. Trailing
// punctuation that commonly follows a URL in prose is left outside the link.
//
// The URL is matched greedily and the trailing punctuation is trimmed in
// code. A lazy match followed by a punctuation lookahead backtracks in
// quadratic time on a long run of dots, and `message` comes from the caller,
// so one request could stall the server (CWE-1333). Don't trim with a regex
// such as /[.,;:!?)\]]+$/ either: it has the same problem.
const URL_REGEX = /https?:\/\/[^\s<>"']+/g
const TRAILING_PUNCTUATION = '.,;:!?)]'
const URL_STOPPERS = '<>"\''

function linkify(escapedLine: string): string {
  return escapedLine.replace(URL_REGEX, (match: string, offset: number, line: string) => {
    // A URL cut off by a quote or angle bracket is not linked. escapeHtml has
    // already encoded those characters, so this only matters for raw text.
    const next = line.charAt(offset + match.length)
    if (next !== '' && URL_STOPPERS.includes(next)) return match
    // Keep at least one character after the scheme, as the old pattern did.
    const minEnd = match.indexOf('//') + 3
    let end = match.length
    while (end > minEnd && TRAILING_PUNCTUATION.includes(match.charAt(end - 1))) end--
    const url = match.slice(0, end)
    return `<a href="${url}">${url}</a>${match.slice(end)}`
  })
}

// Renders plain text as HTML that mirrors what the recipient sees in the
// text/plain part: blank lines separate paragraphs, single newlines become
// <br>, markup characters are escaped, and bare URLs become links.
//
// Previously the HTML part was built as `<p>${message}</p>`, which collapsed
// every newline into one run-on paragraph in HTML-first mail clients and let
// `<`, `>` and `&` in the message be interpreted as markup.
export function renderHtmlBody(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (normalized.length === 0) return ''
  const paragraphs = normalized.split(/\n{2,}/)
  return paragraphs
    .map((para) => {
      const lines = para.split('\n').map((line) => linkify(escapeHtml(line)))
      return `<p>${lines.join('<br>\n')}</p>`
    })
    .join('\n')
}

// Picks the HTML part for an outgoing message. When the caller supplies
// `html`, it is used verbatim (the caller is the sender; their own markup is
// theirs to control) and `message` remains the text/plain fallback. When
// they do not, the text/plain body is rendered into safe HTML as before.
export function chooseHtmlBody(message: string, html: string | undefined): string {
  const explicit = (html ?? '').trim()
  if (explicit.length > 0) return explicit
  return renderHtmlBody(message)
}
