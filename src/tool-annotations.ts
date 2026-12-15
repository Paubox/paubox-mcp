// MCP tool annotations for every Paubox tool, in one table shared by the
// hosted server and the stdio package.
//
// Claude uses these to decide permissions: a tool with readOnlyHint runs
// without asking, and a tool with destructiveHint always asks first. The
// Anthropic Connectors Directory also requires a title and the applicable
// hint on every tool before a server can be listed.
//
// How tools are classified:
// - readOnlyHint: true. Reads nothing but data and changes nothing. Includes
//   exports and attachment downloads.
// - destructiveHint: true. Anything that can't be cleanly taken back or that
//   overwrites or removes existing data: sending or scheduling mail to
//   recipients, cancelling or rescheduling a send, updating or archiving a
//   live form, deleting a domain, mailbox or webhook, overwriting a subscriber
//   or webhook. In a HIPAA product a send is the most consequential thing a
//   tool can do, so sends always prompt.
// - destructiveHint: false. Additive writes that leave existing data alone
//   and can be undone: creating a form, list, subscriber, domain, mailbox or
//   webhook, copying or unarchiving a form, submitting a form, sending feedback.
// - openWorldHint: true. The tool reaches people or systems outside the
//   caller's account: email recipients, form respondents' practices,
//   webhook URLs, the Paubox team.
// - idempotentHint: true. Repeating the same call has no further effect.
//
// registerAnnotatedTools() refuses to register a tool missing from this
// table, so a new tool can't ship without a deliberate classification.

export interface ToolAnnotations {
  title: string
  readOnlyHint: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

const read = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
})

const write = (
  title: string,
  opts: { destructive: boolean; idempotent?: boolean; openWorld?: boolean }
): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: opts.destructive,
  idempotentHint: opts.idempotent ?? false,
  openWorldHint: opts.openWorld ?? false,
})

export const TOOL_ANNOTATIONS: Record<string, ToolAnnotations> = {
  // Email
  validate_credentials: read("Validate Paubox credentials"),
  send_secure_email: write("Send secure email", { destructive: true, openWorld: true }),
  check_email_status: read("Check email delivery status"),
  schedule_email: write("Schedule secure email", { destructive: true, openWorld: true }),
  get_scheduled_email: read("Get scheduled email"),
  reschedule_email: write("Reschedule email", { destructive: true, idempotent: true, openWorld: true }),
  cancel_scheduled_email: write("Cancel scheduled email", { destructive: true, idempotent: true }),

  // Forms
  get_form: read("Get form"),
  submit_form: write("Submit form response", { destructive: false, openWorld: true }),
  list_forms: read("List forms"),
  create_form: write("Create form", { destructive: false }),
  update_form: write("Update form", { destructive: true, idempotent: true }),
  archive_form: write("Archive form", { destructive: true, idempotent: true }),
  unarchive_form: write("Unarchive form", { destructive: false, idempotent: true }),
  copy_form: write("Copy form", { destructive: false }),
  get_form_stats: read("Get form statistics"),
  list_form_submissions: read("List form submissions"),
  export_submissions_csv: read("Export form submissions as CSV"),
  export_submission_pdf: read("Export form submission as PDF"),

  // Email marketing
  list_contacts: read("List contacts"),
  create_contact: write("Create contact", { destructive: false }),
  get_contact: read("Get contact"),
  update_contact: write("Update contact", { destructive: true, idempotent: true }),
  delete_contact: write("Delete contact", { destructive: true, idempotent: true }),
  restore_contact: write("Restore deleted contact", { destructive: false, idempotent: true }),
  list_contact_segments: read("List contact's segments"),
  add_contact_to_segment: write("Add contact to segment", { destructive: false, idempotent: true }),
  remove_contact_from_segment: write("Remove contact from segment", { destructive: true, idempotent: true }),
  list_contact_topics: read("List contact's topic subscriptions"),
  update_contact_topics: write("Update contact's topic subscriptions", { destructive: true, idempotent: true }),
  list_contact_activity: read("List contact activity"),
  get_contact_engagement: read("Get contact engagement"),
  list_contact_consent_history: read("List contact consent history"),
  list_contact_properties: read("List contact properties"),
  create_contact_property: write("Create contact property", { destructive: false }),
  get_contact_property: read("Get contact property"),
  update_contact_property: write("Update contact property", { destructive: true, idempotent: true }),
  delete_contact_property: write("Delete contact property", { destructive: true, idempotent: true }),
  list_contact_imports: read("List contact imports"),
  create_contact_import: write("Create contact import", { destructive: true }),
  get_contact_import: read("Get contact import"),
  preview_contact_import: write("Preview contact import file", { destructive: false, idempotent: true }),
  start_contact_import: write("Start contact import", { destructive: true }),
  list_segments: read("List segments"),
  create_segment: write("Create segment", { destructive: false }),
  preview_segment: read("Preview segment filter"),
  get_segment_metrics: read("Get segment metrics"),
  get_segment: read("Get segment"),
  update_segment: write("Update segment", { destructive: true, idempotent: true }),
  delete_segment: write("Delete segment", { destructive: true, idempotent: true }),
  list_segment_contacts: read("List segment contacts"),
  link_form_to_segment: write("Link form to segment", { destructive: false, idempotent: true }),
  unlink_form_from_segment: write("Unlink form from segment", { destructive: true, idempotent: true }),
  list_topics: read("List topics"),
  create_topic: write("Create topic", { destructive: false }),
  get_topic: read("Get topic"),
  update_topic: write("Update topic", { destructive: true, idempotent: true }),
  delete_topic: write("Delete topic", { destructive: true, idempotent: true }),
  list_events: read("List event definitions"),
  create_event: write("Create event definition", { destructive: false }),
  send_event: write("Send event", { destructive: true, openWorld: true }),
  get_event: read("Get event definition"),
  update_event: write("Update event schema", { destructive: true, idempotent: true }),
  delete_event: write("Delete event definition", { destructive: true, idempotent: true }),
  list_broadcasts: read("List broadcasts"),
  create_broadcast: write("Create draft broadcast", { destructive: false }),
  get_broadcast_metrics: read("Get broadcast metrics"),
  get_broadcast: read("Get broadcast"),
  update_broadcast: write("Update draft broadcast", { destructive: true, idempotent: true }),
  delete_broadcast: write("Delete broadcast", { destructive: true, idempotent: true }),
  duplicate_broadcast: write("Duplicate broadcast", { destructive: false }),
  get_broadcast_audience: read("Get broadcast audience"),
  preview_broadcast: read("Preview broadcast"),
  send_test_broadcast: write("Send test broadcast", { destructive: true, openWorld: true }),
  send_broadcast: write("Send or schedule broadcast", { destructive: true, openWorld: true }),
  cancel_broadcast: write("Cancel broadcast", { destructive: true, idempotent: true }),
  list_broadcast_recipients: read("List broadcast recipients"),
  list_broadcast_clicked_links: read("List broadcast clicked links"),
  list_automations: read("List automations"),
  create_automation: write("Create automation", { destructive: false }),
  get_automation_metrics: read("Get automation metrics"),
  get_automation: read("Get automation"),
  update_automation: write("Update or enable automation", { destructive: true, idempotent: true, openWorld: true }),
  delete_automation: write("Delete automation", { destructive: true, idempotent: true }),
  duplicate_automation: write("Duplicate automation", { destructive: false }),
  stop_automation: write("Stop automation", { destructive: true, idempotent: true }),
  list_automation_runs: read("List automation runs"),
  get_automation_run: read("Get automation run"),
  list_exports: read("List exports"),
  create_export: write("Create export", { destructive: false }),
  get_export: read("Get export"),
  list_audit_log: read("List audit log"),
  get_marketing_settings: read("Get marketing settings"),
  update_marketing_settings: write("Update marketing settings", { destructive: true, idempotent: true }),
  list_templates: read("List templates"),
  create_template: write("Create template", { destructive: false }),
  get_template: read("Get template"),
  update_template: write("Update template draft", { destructive: true, idempotent: true }),
  delete_template: write("Delete template", { destructive: true, idempotent: true }),
  publish_template: write("Publish template", { destructive: true }),
  duplicate_template: write("Duplicate template", { destructive: false }),
  render_template: read("Render template"),
  revert_template: write("Revert template to a version", { destructive: true }),
  list_template_versions: read("List template versions"),
  get_template_version: read("Get template version"),
  list_template_folders: read("List template folders"),
  create_template_folder: write("Create template folder", { destructive: false }),
  get_template_folder: read("Get template folder"),
  update_template_folder: write("Rename template folder", { destructive: true, idempotent: true }),
  delete_template_folder: write("Delete template folder", { destructive: true, idempotent: true }),
  list_suppressions: read("List suppressions"),
  create_suppression: write("Suppress address", { destructive: false, idempotent: true }),
  get_suppression: read("Get suppression"),
  delete_suppression: write("Remove suppression", { destructive: true, idempotent: true }),
  add_suppressions: write("Suppress addresses in bulk", { destructive: false, idempotent: true }),
  remove_suppressions: write("Remove suppressions in bulk", { destructive: true, idempotent: true }),

  validate_marketing_access: read("Validate marketing access"),
  list_subscribers: read("List subscribers"),
  get_subscriber: read("Get subscriber"),
  create_subscriber: write("Create subscriber", { destructive: false }),
  update_subscriber: write("Update subscriber", { destructive: true, idempotent: true }),
  get_subscribed_count: read("Get subscribed count"),
  list_marketing_lists: read("List marketing lists"),
  list_subscription_lists: read("List subscription lists"),
  create_subscription_list: write("Create subscription list", { destructive: false }),
  list_dynamic_lists: read("List dynamic lists"),
  list_subscriber_custom_fields: read("List subscriber custom fields"),
  list_campaign_sends: read("List campaign sends"),
  list_campaign_deliveries: read("List campaign deliveries"),
  get_campaign_analytics: read("Get campaign analytics"),
  get_marketing_bulk_job: read("Get marketing bulk job status"),

  // Sending domains
  list_sending_domains: read("List sending domains"),
  add_sending_domain: write("Add sending domain", { destructive: false, idempotent: true }),
  get_sending_domain: read("Get sending domain"),
  verify_sending_domain: write("Verify sending domain", { destructive: false, idempotent: true }),
  delete_sending_domain: write("Delete sending domain", { destructive: true, idempotent: true }),

  // Inbound email
  list_receiving_domains: read("List receiving domains"),
  create_receiving_domain: write("Create receiving domain", { destructive: false }),
  get_receiving_domain: read("Get receiving domain"),
  delete_receiving_domain: write("Delete receiving domain", { destructive: true, idempotent: true }),
  list_receiving_mailboxes: read("List receiving mailboxes"),
  create_receiving_mailbox: write("Create receiving mailbox", { destructive: false }),
  get_receiving_mailbox: read("Get receiving mailbox"),
  delete_receiving_mailbox: write("Delete receiving mailbox", { destructive: true, idempotent: true }),
  list_received_emails: read("List received emails"),
  get_received_email: read("Get received email"),
  get_received_email_attachment: read("Get received email attachment"),

  // Webhooks
  list_webhook_endpoints: read("List webhook endpoints"),
  create_webhook_endpoint: write("Create webhook endpoint", { destructive: false, openWorld: true }),
  get_webhook_endpoint: read("Get webhook endpoint"),
  update_webhook_endpoint: write("Update webhook endpoint", { destructive: true, idempotent: true, openWorld: true }),
  delete_webhook_endpoint: write("Delete webhook endpoint", { destructive: true, idempotent: true }),

  // paubox.toml (account as code)
  pull_project_config: read("Pull account config as paubox.toml"),
  plan_project_config: read("Plan paubox.toml changes"),
  // Can delete and overwrite (with prune, and on update), so always asks.
  apply_project_config: write("Apply paubox.toml to the account", { destructive: true, openWorld: true }),

  // Feedback
  submit_feedback: write("Send feedback to Paubox", { destructive: false, openWorld: true }),
}

/**
 * Make server.tool(name, description, schema, handler) register the tool
 * with its annotations from TOOL_ANNOTATIONS. Throws at registration for a
 * tool with no entry, so a missing classification fails at startup and in
 * tests rather than shipping silently.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerAnnotatedTools(server: any): void {
  const original = server.tool.bind(server)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  server.tool = (...args: any[]) => {
    const name = args[0]
    const annotations = typeof name === "string" ? TOOL_ANNOTATIONS[name] : undefined
    if (!annotations) {
      throw new Error(
        `Tool "${String(name)}" has no entry in TOOL_ANNOTATIONS (src/tool-annotations.ts). ` +
          "Classify it as read-only or destructive before registering it."
      )
    }
    if (args.length === 4 && typeof args[3] === "function") {
      // (name, description, schema, handler) -> (name, description, schema, annotations, handler)
      return original(args[0], args[1], args[2], annotations, args[3])
    }
    throw new Error(
      `Tool "${name}" must be registered as server.tool(name, description, schema, handler) ` +
        "so its annotations can be applied."
    )
  }
}
