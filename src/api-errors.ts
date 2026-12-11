// Error text for Paubox APIs that answer failures as {"errors":[{"code","title","details"}]}.
// Lives in src/ so the stdio build shares it. Only what the API returned goes in
// the text, never the tool's arguments (HIPAA).

/** Each entry's `details` (the reason), else its `title` (only the status text); "" if neither. */
export function errorsDetail(body: unknown): string {
  if (typeof body !== "object" || body === null) return ""
  const errors = (body as Record<string, unknown>).errors
  if (!Array.isArray(errors)) return ""
  return errors
    .map((entry) => {
      if (typeof entry === "string") return entry
      if (typeof entry !== "object" || entry === null) return ""
      const record = entry as Record<string, unknown>
      const text = [record.details, record.title, record.message, record.detail].find(
        (value): value is string => typeof value === "string" && value.length > 0
      )
      return text ?? ""
    })
    .filter((part) => part.length > 0)
    .join("; ")
}

export const FORBIDDEN_HINT =
  "The API key was accepted but is not allowed to do this: it may lack access to this API, or the account may be under review or not enabled for it."

export const WEBHOOK_FORBIDDEN_HINT =
  "The API key was accepted but may not be scoped for one of the requested events."

// A 403 is a different fix from a bad key (401), so it must not say the key was rejected.
export function forbiddenMessage(api: string, detail: string, hint = FORBIDDEN_HINT): string {
  return `Paubox ${api} refused the request (HTTP 403)${detail ? `: ${detail.replace(/\.$/, "")}` : ""}. ${hint}`
}
