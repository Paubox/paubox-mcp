import { connectionsConfig } from '../../../lib/iam-connections'
import { getPublicOrigin } from '../../../lib/origin'

export async function GET(request: Request) {
  const origin = getPublicOrigin(request)

  return Response.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
      ...(connectionsConfig() && {
        revocation_endpoint: `${origin}/oauth/revoke`,
        revocation_endpoint_auth_methods_supported: ['none'],
      }),
    },
    { headers: { 'Cache-Control': 'public, max-age=3600' } }
  )
}
