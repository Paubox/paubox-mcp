// Submitting a form response, shared by both builds.
//
// Forms take responses from anyone, so the first request carries no key. A form
// that requires hCaptcha refuses it, because no person is here to pass the
// check, unless the request carries a key that can access the form. The key goes
// out only then: sent every time, it would also let a response into an
// unpublished form.

export const SUBMIT_FORM_DESCRIPTION =
  "Submit a response to a Paubox Form. Provide the form UUID and key-value pairs matching the form's field schema (obtainable via get_form). Optionally include file attachments as base64-encoded content. No API credentials required, unless the form requires hCaptcha: then the connection needs an API key with the \"forms\" scope that can access the form."

export const CAPTCHA_REQUIRED_MESSAGE =
  'Nothing was submitted: this form requires hCaptcha. To submit it from here, connect with an API key that has the "forms" scope and can access the form. Anyone else can submit it on the form page.'

export type SubmissionResponse = { status: number; data: unknown }

/** Sends the response with the given extra headers. Must resolve, not throw, on a 422. */
export type PostSubmission = (headers: Record<string, string>) => Promise<SubmissionResponse>

export function isCaptchaRequired({ status, data }: SubmissionResponse): boolean {
  return status === 422 && (data as { code?: unknown } | null | undefined)?.code === 'captcha_required'
}

/** Nothing is stored when hCaptcha is required, so sending again can't duplicate a response. */
export async function submitWithKeyIfRequired(
  post: PostSubmission,
  apiKey: string | undefined,
): Promise<SubmissionResponse> {
  const response = await post({})
  const key = apiKey?.trim()
  return key && isCaptchaRequired(response) ? post({ Authorization: `Bearer ${key}` }) : response
}
