// OpenAI domain verification for the ChatGPT Directory listing.
// The plugin portal issues a challenge token; set it as OPENAI_APPS_CHALLENGE and
// this route serves it as plain text at /.well-known/openai-apps-challenge.
// Without the variable it answers 404, so nothing is claimed by accident.
export async function GET() {
  const token = process.env.OPENAI_APPS_CHALLENGE?.trim()
  if (!token) return new Response('Not Found', { status: 404 })
  return new Response(token, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}
