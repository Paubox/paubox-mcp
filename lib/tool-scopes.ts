// ADR-054 §6: a signed-in connection lists only the tools its key's scopes can
// use. Each tool needs any one of its scopes; an empty list needs none.
const SCOPE_GROUPS: Array<[scopes: readonly string[], tools: readonly string[]]> = [
  // pb_email_api and paubox_marketing accept a key with either scope.
  [['email_api', 'marketing'], [
    'validate_credentials', 'send_secure_email', 'check_email_status', 'schedule_email',
    'get_scheduled_email', 'reschedule_email', 'cancel_scheduled_email',
    'list_sending_domains', 'get_sending_domain', 'verify_sending_domain',
    'list_receiving_domains', 'create_receiving_domain', 'get_receiving_domain',
    'delete_receiving_domain', 'list_receiving_mailboxes', 'create_receiving_mailbox',
    'get_receiving_mailbox', 'delete_receiving_mailbox', 'list_received_emails',
    'get_received_email', 'get_received_email_attachment',
    'validate_marketing_access', 'list_subscribers', 'get_subscriber', 'create_subscriber',
    'update_subscriber', 'get_subscribed_count', 'list_marketing_lists', 'list_subscription_lists',
    'create_subscription_list', 'list_dynamic_lists', 'list_subscriber_custom_fields',
    'list_campaign_sends', 'list_campaign_deliveries', 'get_campaign_analytics',
    'get_marketing_bulk_job',
  ]],
  // pb_email_api adds and removes domains only for a full-access key, which sign-in never grants.
  [['full_access'], ['add_sending_domain', 'delete_sending_domain']],
  // paubox.toml also pulls and applies webhooks, which need email_api.
  [['email_api'], ['pull_project_config', 'plan_project_config', 'apply_project_config']],
  [['forms'], [
    'list_forms', 'create_form', 'update_form', 'archive_form', 'unarchive_form', 'copy_form',
    'get_form_stats', 'list_form_submissions', 'export_submissions_csv', 'export_submission_pdf',
  ]],
  // pb_webhooks subscribes forms events with forms and email events with email_api.
  [['email_api', 'forms'], [
    'list_webhook_endpoints', 'create_webhook_endpoint', 'get_webhook_endpoint',
    'update_webhook_endpoint', 'delete_webhook_endpoint',
  ]],
  // Credential-free, so every connection lists them.
  [[], ['get_form', 'submit_form', 'submit_feedback']],
]

export const TOOL_SCOPES: ReadonlyMap<string, readonly string[]> = new Map(
  SCOPE_GROUPS.flatMap(([scopes, tools]) => tools.map((tool) => [tool, scopes] as const)),
)

export function toolAllowed(tool: string, keyScopes: readonly string[] | undefined): boolean {
  const needs = TOOL_SCOPES.get(tool)
  if (!needs) throw new Error(`Tool "${tool}" has no entry in TOOL_SCOPES (lib/tool-scopes.ts).`)
  // No scopes known (a header key, an older token, IAM unreachable): list everything.
  // full_access alone too: IAM leaves out its product scopes when its product lookup fails.
  if (!keyScopes || keyScopes.includes('full_access')) return true
  return needs.length === 0 || needs.some((scope) => keyScopes.includes(scope))
}

type ToolRegistrar = { tool: (name: string, ...rest: unknown[]) => { disable(): void } }

/** Register every tool, disabling those the key's scopes can't use: tools/list leaves them out. */
export function limitToolsToScopes(server: ToolRegistrar, keyScopes: readonly string[] | undefined): void {
  const register = server.tool.bind(server)
  server.tool = (name, ...rest) => {
    const allowed = toolAllowed(name, keyScopes)
    const tool = register(name, ...rest)
    if (!allowed) tool.disable()
    return tool
  }
}
