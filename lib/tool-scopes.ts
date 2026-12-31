// ADR-054 §6: a signed-in connection lists only the tools its key's scopes can
// use. Each tool needs any one of its scopes; an empty list needs none.
const SCOPE_GROUPS: Array<[scopes: readonly string[], tools: readonly string[]]> = [
  [['email_api'], [
    'validate_credentials', 'send_secure_email', 'check_email_status', 'schedule_email',
    'get_scheduled_email', 'reschedule_email', 'cancel_scheduled_email',
    'list_sending_domains', 'get_sending_domain', 'verify_sending_domain',
    'list_receiving_domains', 'create_receiving_domain', 'get_receiving_domain',
    'delete_receiving_domain', 'list_receiving_mailboxes', 'create_receiving_mailbox',
    'get_receiving_mailbox', 'delete_receiving_mailbox', 'list_received_emails',
    'get_received_email', 'get_received_email_attachment',
    'pull_project_config', 'plan_project_config', 'apply_project_config',
  ]],
  // Marketing is part of the Email API: either key lists every Marketing tool, legacy included.
  [['email_api', 'marketing'], [
    'list_contacts', 'get_contact', 'create_contact', 'update_contact', 'delete_contact',
    'restore_contact', 'update_contact_segments', 'update_contact_topics',
    'list_contact_properties', 'manage_contact_property', 'list_contact_imports',
    'create_contact_import', 'preview_contact_import', 'start_contact_import', 'list_segments',
    'list_segment_contacts', 'preview_segment', 'get_segment_metrics', 'manage_segment',
    'list_topics', 'manage_topic', 'list_events', 'manage_event', 'send_event', 'list_broadcasts',
    'create_broadcast', 'get_broadcast_metrics', 'update_broadcast', 'delete_broadcast',
    'duplicate_broadcast', 'get_broadcast_audience', 'preview_broadcast', 'send_test_broadcast',
    'send_broadcast', 'cancel_broadcast', 'list_broadcast_recipients',
    'list_broadcast_clicked_links', 'list_automations', 'create_automation',
    'get_automation_metrics', 'update_automation', 'delete_automation', 'duplicate_automation',
    'stop_automation', 'list_automation_runs', 'list_exports', 'create_export', 'list_audit_log',
    'get_marketing_settings', 'update_marketing_settings', 'list_templates', 'create_template',
    'update_template', 'delete_template', 'publish_template', 'duplicate_template',
    'render_template', 'list_template_versions', 'list_template_folders', 'manage_template_folder',
    'list_suppressions', 'add_suppressions', 'remove_suppressions',
  ]],
  [['email_api', 'marketing'], [
    'validate_marketing_access', 'list_subscribers', 'get_subscriber', 'create_subscriber',
    'update_subscriber', 'get_subscribed_count', 'list_marketing_lists', 'list_subscription_lists',
    'create_subscription_list', 'list_dynamic_lists', 'list_subscriber_custom_fields',
    'list_campaign_sends', 'list_campaign_deliveries', 'get_campaign_analytics',
    'get_marketing_bulk_job',
  ]],
  // pb_email_api adds and removes domains only for a full-access key, which sign-in never grants.
  [['full_access'], ['add_sending_domain', 'delete_sending_domain']],
  [['forms'], [
    'list_forms', 'create_form', 'update_form', 'archive_form', 'unarchive_form', 'copy_form',
    'get_form_stats', 'get_form_analytics', 'list_form_submissions', 'export_submissions_csv', 'export_submission_pdf',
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
  // No scopes known (a header key, a token from before scopes, a first token issued while IAM
  // couldn't answer): list everything.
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
