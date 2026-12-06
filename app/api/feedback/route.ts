import { handleFeedbackRequest } from '../../../lib/feedback'

// Agent feedback from the stdio MCP package and paubox-cli.
// See lib/feedback.ts for delivery and src/feedback.ts for the payload.
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  return handleFeedbackRequest(req)
}
