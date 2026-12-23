// Reads a request body as text, refusing anything over maxBytes. The OAuth and
// registration endpoints are unauthenticated, so they must not buffer whatever
// an anonymous caller sends. A declared Content-Length over the cap is refused
// up front; a chunked body has none, so reading stops at the cap instead.
// Decodes as request.text() does (UTF-8, BOM dropped). Returns null when the
// body is too large.
export async function readCappedBody(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? '0') > maxBytes) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => {})
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}
