import axios, { AxiosRequestConfig } from 'axios'
import { EMAIL_API_BASE_URL } from './paubox-email'

export type DomainsHttpRequest = (
  config: AxiosRequestConfig,
) => Promise<{ status: number; data: unknown }>

export class PauboxDomainsError extends Error {
  status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'PauboxDomainsError'
    this.status = status
  }
}

export function domainErrorDetail(data: unknown): string {
  if (typeof data === 'string') return data.trim().slice(0, 300)
  if (typeof data !== 'object' || data === null) return ''
  const errors = (data as Record<string, unknown>).errors
  if (!Array.isArray(errors)) return ''
  return errors
    .map((entry) => {
      if (typeof entry !== 'object' || entry === null) return ''
      const record = entry as Record<string, unknown>
      const text = record.details ?? record.title
      return typeof text === 'string' ? text : ''
    })
    .filter((part) => part.length > 0)
    .join('; ')
}

function mapErrorResponse(status: number, data: unknown): PauboxDomainsError {
  const detail = domainErrorDetail(data)
  if (status === 401) {
    return new PauboxDomainsError(
      `Paubox rejected the API key (HTTP 401)${detail ? `: ${detail}` : ''}`,
      status,
    )
  }
  if (status === 404) {
    return new PauboxDomainsError(
      `${detail || 'Domain not found'}. Use list_sending_domains to see the domains this API key can see.`,
      status,
    )
  }
  return new PauboxDomainsError(
    `Paubox Email API error (HTTP ${status})${detail ? `: ${detail}` : ''}`,
    status,
  )
}

export type DomainsClientOptions = {
  apiKey: string
  baseUrl?: string
  http?: DomainsHttpRequest
}

export function createDomainsClient({
  apiKey,
  baseUrl = EMAIL_API_BASE_URL,
  http = axios.request,
}: DomainsClientOptions) {
  async function request(config: AxiosRequestConfig): Promise<{ status: number; data: unknown }> {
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
      throw mapErrorResponse(res.status, res.data)
    }
    return res
  }

  const path = (id: string) => `/domains/${encodeURIComponent(id)}`

  return {
    async listDomains(): Promise<unknown> {
      return (await request({ method: 'get', url: '/domains' })).data
    },

    async addDomain(name: string): Promise<{ created: boolean; domain: unknown }> {
      const res = await request({ method: 'post', url: '/domains', data: { name } })
      const body = res.data as { data?: unknown }
      return { created: res.status === 201, domain: body?.data ?? res.data }
    },

    async getDomain(id: string): Promise<unknown> {
      return (await request({ method: 'get', url: path(id) })).data
    },

    async verifyDomain(id: string): Promise<unknown> {
      return (await request({ method: 'post', url: `${path(id)}/verify` })).data
    },

    async deleteDomain(id: string): Promise<void> {
      await request({ method: 'delete', url: path(id) })
    },
  }
}

export type PauboxDomainsClient = ReturnType<typeof createDomainsClient>
