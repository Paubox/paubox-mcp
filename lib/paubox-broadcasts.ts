import axios, { AxiosRequestConfig } from 'axios'
import { EMAIL_API_BASE_URL } from './paubox-email'

// Client for the marketing broadcast endpoints of the Paubox Email API
// (/v1/email/broadcasts). These use the marketing error envelope
// {statusCode, name, message}, not the message endpoints' {errors: [...]}.

export type BroadcastsHttpRequest = (
  config: AxiosRequestConfig,
) => Promise<{ status: number; data: unknown }>

export class PauboxBroadcastsError extends Error {
  status?: number
  code?: string

  constructor(message: string, status?: number, code?: string) {
    super(message)
    this.name = 'PauboxBroadcastsError'
    this.status = status
    this.code = code
  }
}

export function broadcastErrorMessage(status: number, data: unknown): PauboxBroadcastsError {
  const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>
  const code = typeof record.name === 'string' ? record.name : undefined
  const message = typeof record.message === 'string' ? record.message : ''
  if (status === 409) {
    return new PauboxBroadcastsError(
      `Paubox refused the send (HTTP 409${code ? `, ${code}` : ''})${message ? `: ${message}` : ''}. ` +
        'If the audience grew since it was approved, quote the cost again with get_cost and reconfirm.',
      status,
      code,
    )
  }
  if (status === 404) {
    return new PauboxBroadcastsError(
      `${message || 'Broadcast not found'}. Broadcast ids are UUIDs from the Paubox dashboard or the broadcasts API.`,
      status,
      code,
    )
  }
  return new PauboxBroadcastsError(
    `Paubox Email API error (HTTP ${status}${code ? `, ${code}` : ''})${message ? `: ${message}` : ''}`,
    status,
    code,
  )
}

export type BroadcastsClientOptions = {
  apiKey: string
  baseUrl?: string
  http?: BroadcastsHttpRequest
}

export function createBroadcastsClient({
  apiKey,
  baseUrl = EMAIL_API_BASE_URL,
  http = axios.request,
}: BroadcastsClientOptions) {
  async function request(config: AxiosRequestConfig): Promise<unknown> {
    const res = await http({
      ...config,
      url: `${baseUrl}${config.url}`,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 15000,
      validateStatus: () => true,
    })
    if (res.status < 200 || res.status >= 300) {
      throw broadcastErrorMessage(res.status, res.data)
    }
    return res.data
  }

  const path = (id: string) => `/broadcasts/${encodeURIComponent(id)}`

  return {
    // Who would receive the broadcast if it were sent now.
    async getAudience(broadcastId: string): Promise<unknown> {
      return request({ method: 'get', url: `${path(broadcastId)}/audience` })
    },

    // Sends now, or at scheduledAt. expectedRecipientsCount makes Paubox
    // refuse (409) if the audience is now more than 5% larger.
    async send(
      broadcastId: string,
      opts: { scheduledAt?: string | null; expectedRecipientsCount?: number | null } = {},
    ): Promise<unknown> {
      const data: Record<string, unknown> = {}
      if (opts.scheduledAt) data.scheduled_at = opts.scheduledAt
      if (typeof opts.expectedRecipientsCount === 'number') {
        data.expected_recipients_count = opts.expectedRecipientsCount
      }
      return request({ method: 'post', url: `${path(broadcastId)}/send`, data })
    },
  }
}

export type PauboxBroadcastsClient = ReturnType<typeof createBroadcastsClient>
