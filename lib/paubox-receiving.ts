import axios, { AxiosRequestConfig } from 'axios'
import { Readable } from 'stream'
import { EMAIL_API_BASE_URL } from './paubox-email'

export type ReceivingHttpRequest = (
  config: AxiosRequestConfig,
) => Promise<{ status: number; data: unknown; headers?: unknown }>

export type ReceivedAttachment = {
  filename: string | null
  contentType: string | null
  size: number
  content: Buffer
}

export class PauboxReceivingError extends Error {
  status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'PauboxReceivingError'
    this.status = status
  }
}

function extractErrorDetail(data: unknown): string {
  if (typeof data === 'string') {
    return data.trim().length > 0 ? data.slice(0, 300) : ''
  }
  if (typeof data !== 'object' || data === null) return ''
  const body = data as Record<string, unknown>
  const errors = body.errors
  if (Array.isArray(errors)) {
    const parts = errors
      .map((entry) => {
        if (typeof entry === 'string') return entry
        if (typeof entry === 'object' && entry !== null) {
          const record = entry as Record<string, unknown>
          const message = record.title ?? record.message ?? record.detail
          if (typeof message === 'string') return message
        }
        return ''
      })
      .filter((part) => part.length > 0)
    if (parts.length > 0) return parts.join('; ')
  }
  const message = body.message ?? body.error ?? body.detail
  return typeof message === 'string' ? message : ''
}

function toBuffer(data: unknown): Buffer | undefined {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

function decodeBody(data: unknown): unknown {
  const bytes = toBuffer(data)
  if (!bytes) return data
  const text = bytes.toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === 'string') return value
  }
  return undefined
}

function declaredLength(headers: unknown): number | undefined {
  const value = headerValue(headers, 'content-length')?.trim()
  return value && /^\d+$/.test(value) ? Number(value) : undefined
}

// Reads a response body, but stops once it passes `limit` bytes: a stream is
// destroyed there rather than drained, so an oversized body is never held in
// memory. `complete` is false when the limit cut the body short, and `bytes`
// then holds only what came before it; `size` is the full size when known.
async function readLimited(
  data: unknown,
  limit: number,
): Promise<{ bytes: Buffer; complete: boolean; size?: number }> {
  if (!(data instanceof Readable)) {
    const bytes = toBuffer(data) ?? Buffer.from(String(data ?? ''))
    return bytes.byteLength > limit
      ? { bytes: bytes.subarray(0, limit), complete: false, size: bytes.byteLength }
      : { bytes, complete: true, size: bytes.byteLength }
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of data) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (total + bytes.byteLength > limit) {
      data.destroy()
      return { bytes: Buffer.concat(chunks), complete: false }
    }
    chunks.push(bytes)
    total += bytes.byteLength
  }
  return { bytes: Buffer.concat(chunks), complete: true, size: total }
}

function attachmentTooLarge(limit: number, size?: number): PauboxReceivingError {
  const exceeds = size === undefined ? 'exceeds' : `is ${size} bytes, which exceeds`
  return new PauboxReceivingError(
    `the attachment ${exceeds} the ${limit} byte limit for tool output. Fetch it from the attachment's download_url instead.`,
  )
}

function decodeExtendedValue(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

export function filenameFromContentDisposition(header: string | null | undefined): string | null {
  if (!header) return null
  const extended = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header)
  const decoded = extended ? decodeExtendedValue(extended[1].trim()) : null
  if (decoded) return decoded
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(header)
  if (!plain) return null
  return plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2]
}

function mapErrorResponse(status: number, data: unknown): PauboxReceivingError {
  const detail = extractErrorDetail(data)
  if (status === 401 || status === 403) {
    return new PauboxReceivingError(
      `Paubox Receiving API rejected the API key (HTTP ${status})${detail ? `: ${detail}` : ''}`,
      status,
    )
  }
  if (status === 404) {
    return new PauboxReceivingError(
      detail || 'Not found.',
      404,
    )
  }
  return new PauboxReceivingError(
    `Paubox Receiving API error (HTTP ${status})${detail ? `: ${detail}` : ''}`,
    status,
  )
}

export type ReceivingClientOptions = {
  apiKey: string
  baseUrl?: string
  http?: ReceivingHttpRequest
}

export function createReceivingClient({
  apiKey,
  baseUrl = EMAIL_API_BASE_URL,
  http = axios.request,
}: ReceivingClientOptions) {
  // Every request goes through here, so the id check covers them all.
  async function dispatch(config: AxiosRequestConfig) {
    // encodeURIComponent leaves "." and ".." as they are, and the URL parser
    // collapses such a segment, so an id of ".." would retarget the request at
    // the parent resource (DELETE .../mailboxes/.. deletes the whole domain).
    if ((config.url ?? '').split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
      throw new Error('An ID cannot be "." or "..".')
    }
    return http({
      ...config,
      url: `${baseUrl}${config.url}`,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(config.headers ?? {}),
      },
      timeout: 15000,
      validateStatus: () => true,
    })
  }

  async function send(config: AxiosRequestConfig) {
    const res = await dispatch(config)
    if (res.status < 200 || res.status >= 300) {
      throw mapErrorResponse(res.status, decodeBody(res.data))
    }
    return res
  }

  async function request<T>(config: AxiosRequestConfig): Promise<T> {
    return (await send(config)).data as T
  }

  return {
    async listDomains(): Promise<unknown> {
      return request({ method: 'get', url: '/receiving/domains' })
    },

    async createDomain(slug?: string): Promise<unknown> {
      const body: Record<string, unknown> = {}
      if (slug !== undefined) body.slug = slug
      return request({ method: 'post', url: '/receiving/domains', data: body })
    },

    async getDomain(id: string): Promise<unknown> {
      return request({
        method: 'get',
        url: `/receiving/domains/${encodeURIComponent(id)}`,
      })
    },

    async deleteDomain(id: string): Promise<unknown> {
      return request({
        method: 'delete',
        url: `/receiving/domains/${encodeURIComponent(id)}`,
      })
    },

    async listMailboxes(domainId: string): Promise<unknown> {
      return request({
        method: 'get',
        url: `/receiving/domains/${encodeURIComponent(domainId)}/mailboxes`,
      })
    },

    async createMailbox(
      domainId: string,
      params: { name: string; quota_bytes?: number },
    ): Promise<unknown> {
      const body: Record<string, unknown> = { name: params.name }
      if (params.quota_bytes !== undefined) body.quota_bytes = params.quota_bytes
      return request({
        method: 'post',
        url: `/receiving/domains/${encodeURIComponent(domainId)}/mailboxes`,
        data: body,
      })
    },

    async getMailbox(domainId: string, mailboxId: string): Promise<unknown> {
      return request({
        method: 'get',
        url: `/receiving/domains/${encodeURIComponent(domainId)}/mailboxes/${encodeURIComponent(mailboxId)}`,
      })
    },

    async deleteMailbox(domainId: string, mailboxId: string): Promise<unknown> {
      return request({
        method: 'delete',
        url: `/receiving/domains/${encodeURIComponent(domainId)}/mailboxes/${encodeURIComponent(mailboxId)}`,
      })
    },

    async listReceivedEmails(params: {
      limit?: number
      after?: string
      before?: string
    } = {}): Promise<unknown> {
      const query: Record<string, string | number> = {}
      if (params.limit !== undefined) query.limit = params.limit
      if (params.after !== undefined) query.after = params.after
      if (params.before !== undefined) query.before = params.before
      return request({ method: 'get', url: '/receiving', params: query })
    },

    async getReceivedEmail(emailId: string): Promise<unknown> {
      return request({
        method: 'get',
        url: `/receiving/${encodeURIComponent(emailId)}`,
      })
    },

    // Refuses an attachment over maxBytes without reading more than maxBytes
    // of it. The body is streamed: axios settles a stream response on its
    // headers, so the request is tracked as the HTTP status it got, and the
    // refusal is an ordinary error result, not a failed request.
    async getReceivedEmailAttachment(
      emailId: string,
      attachmentId: string,
      { maxBytes = Infinity }: { maxBytes?: number } = {},
    ): Promise<ReceivedAttachment> {
      const res = await dispatch({
        method: 'get',
        url: `/receiving/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(attachmentId)}`,
        responseType: 'stream',
      })
      if (res.status < 200 || res.status >= 300) {
        const body = res.data instanceof Readable ? (await readLimited(res.data, maxBytes)).bytes : res.data
        throw mapErrorResponse(res.status, decodeBody(body))
      }
      const declared = declaredLength(res.headers)
      if (declared !== undefined && declared > maxBytes) {
        if (res.data instanceof Readable) res.data.destroy()
        throw attachmentTooLarge(maxBytes, declared)
      }
      const body = await readLimited(res.data, maxBytes)
      if (!body.complete) throw attachmentTooLarge(maxBytes, body.size)
      const content = body.bytes
      return {
        filename: filenameFromContentDisposition(headerValue(res.headers, 'content-disposition')),
        contentType: headerValue(res.headers, 'content-type') ?? null,
        size: content.byteLength,
        content,
      }
    },
  }
}

export type PauboxReceivingClient = ReturnType<typeof createReceivingClient>
