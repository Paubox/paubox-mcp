// Muse connector-submission domain verification.
// The submission portal issues a challenge token; set it as MUSE_CHALLENGE and
// this route serves `muse-challenge=<token>` as plain text at
// /.well-known/muse-challenge/<token>. Any other token, or no variable, answers
// 404, so nothing is claimed by accident.
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const expected = process.env.MUSE_CHALLENGE?.trim()
  const { token } = await params
  if (!expected || token !== expected) return new Response('Not Found', { status: 404 })
  return new Response(`muse-challenge=${expected}`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}
