import { spawn } from 'child_process'
import path from 'path'

const BOOT_TIMEOUT_MS = 15_000

// The container runs this standalone server (see Dockerfile); `pnpm test` builds it.
function bootStandaloneServer(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(process.cwd(), '.next', 'standalone', 'server.js')], {
      env: { ...process.env, HOSTNAME: '127.0.0.1', PORT: '3919', ...env },
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    const stillRunning = setTimeout(() => child.kill(), BOOT_TIMEOUT_MS)
    child.on('exit', (code) => {
      clearTimeout(stillRunning)
      resolve({ code, output })
    })
  })
}

describe('server startup', () => {
  it('exits before serving anything when PAUBOX_API_BASE_URL is malformed', async () => {
    const { code, output } = await bootStandaloneServer({ PAUBOX_API_BASE_URL: 'htps://api.paubox.com' })

    expect(code).toBe(1)
    expect(output).toContain('PAUBOX_API_BASE_URL must be an https URL with no query or fragment: htps://api.paubox.com')
  }, BOOT_TIMEOUT_MS + 5_000)

  it('exits before serving anything when only one of the sign-in URLs is set', async () => {
    const { code, output } = await bootStandaloneServer({
      PAUBOX_SIGN_IN_APPROVAL_URL: '',
      PAUBOX_IAM_URL: 'https://iam.prod.paubox.net',
    })

    expect(code).toBe(1)
    expect(output).toContain('Set both PAUBOX_SIGN_IN_APPROVAL_URL and PAUBOX_IAM_URL, or neither')
  }, BOOT_TIMEOUT_MS + 5_000)

  it('exits before serving anything when only some of the Vercel credentials are set', async () => {
    const { code, output } = await bootStandaloneServer({
      VERCEL_CLIENT_ID: 'oac_integration',
      VERCEL_CLIENT_SECRET: 'integration-secret',
    })

    expect(code).toBe(1)
    expect(output).toContain('Set all of VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_APP_CLIENT_ID, VERCEL_APP_CLIENT_SECRET, or none')
  }, BOOT_TIMEOUT_MS + 5_000)
})
