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
//   or webhook, creating a contact or subscriber (either can revive or update
//   an existing one). In a HIPAA product a send is the most consequential
//   thing a tool can do, so sends always prompt.
// - destructiveHint: false. Additive writes that leave existing data alone
//   and can be undone: creating a form, list, domain, mailbox or webhook,
//   copying or unarchiving a form, submitting a form, sending feedback.
// - openWorldHint: true. The tool reaches people or systems outside the
//   caller's account: email recipients, form respondents' practices,
//   webhook URLs, the Paubox team, imports that can start automations.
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
  // Open world: `recipient` emails every submission to any address given, and `active` publishes it.
  create_form: write("Create form", { destructive: false, openWorld: true }),
  update_form: write("Update form", { destructive: true, idempotent: true, openWorld: true }),
  archive_form: write("Archive form", { destructive: true, idempotent: true }),
  unarchive_form: write("Unarchive form", { destructive: false, idempotent: true }),
  copy_form: write("Copy form", { destructive: false }),
  get_form_stats: read("Get form statistics"),
  get_form_analytics: read("Get form analytics"),
  list_form_submissions: read("List form submissions"),
  export_submissions_csv: read("Export form submissions as CSV"),
  export_submission_pdf: read("Export form submission as PDF"),

  // Email marketing
  list_contacts: read("List contacts"),
  get_contact: read("Get contact or its segments, topics or activity"),
  create_contact: write("Create contact", { destructive: true }),
  update_contact: write("Update contact", { destructive: true, idempotent: true }),
  delete_contact: write("Delete contact", { destructive: true, idempotent: true }),
  restore_contact: write("Restore deleted contact", { destructive: false, idempotent: true }),
  update_contact_segments: write("Add or remove contact from segment", { destructive: true, idempotent: true }),
  update_contact_topics: write("Update contact's topic subscriptions", { destructive: true, idempotent: true }),
  list_contact_properties: read("List or get contact properties"),
  manage_contact_property: write("Create, update or delete contact property", { destructive: true }),
  list_contact_imports: read("List or get contact imports"),
  create_contact_import: write("Create contact import", { destructive: true, openWorld: true }),
  preview_contact_import: write("Preview contact import file", { destructive: false, idempotent: true }),
  start_contact_import: write("Start contact import", { destructive: true, openWorld: true }),
  list_segments: read("List or get segments"),
  list_segment_contacts: read("List segment contacts"),
  preview_segment: read("Preview segment filter"),
  get_segment_metrics: read("Get segment metrics"),
  manage_segment: write("Create, update, delete or link form to segment", { destructive: true }),
  list_topics: read("List or get topics"),
  manage_topic: write("Create, update or delete topic", { destructive: true }),
  list_events: read("List or get event definitions"),
  manage_event: write("Create, update or delete event definition", { destructive: true }),
  send_event: write("Send event", { destructive: true, openWorld: true }),
  list_broadcasts: read("List or get broadcasts"),
  create_broadcast: write("Create draft broadcast", { destructive: false }),
  get_broadcast_metrics: read("Get broadcast metrics"),
  update_broadcast: write("Update draft broadcast", { destructive: true, idempotent: true }),
  delete_broadcast: write("Delete broadcast", { destructive: true, idempotent: true }),
  duplicate_broadcast: write("Duplicate broadcast", { destructive: false }),
  get_broadcast_audience: read("Get broadcast audience and send confirmation"),
  preview_broadcast: read("Preview broadcast"),
  send_test_broadcast: write("Send test broadcast", { destructive: true, openWorld: true }),
  send_broadcast: write("Send or schedule broadcast", { destructive: true, openWorld: true }),
  cancel_broadcast: write("Cancel broadcast", { destructive: true, idempotent: true }),
  list_broadcast_recipients: read("List broadcast recipients"),
  list_broadcast_clicked_links: read("List broadcast clicked links"),
  list_automations: read("List or get automations"),
  create_automation: write("Create automation", { destructive: false }),
  get_automation_metrics: read("Get automation metrics"),
  update_automation: write("Update or enable automation", { destructive: true, idempotent: true, openWorld: true }),
  delete_automation: write("Delete automation", { destructive: true, idempotent: true }),
  duplicate_automation: write("Duplicate automation", { destructive: false }),
  stop_automation: write("Stop automation", { destructive: true, idempotent: true }),
  list_automation_runs: read("List or get automation runs"),
  list_exports: read("List or get exports"),
  create_export: write("Create export", { destructive: false }),
  list_audit_log: read("List audit log"),
  get_marketing_settings: read("Get marketing settings"),
  update_marketing_settings: write("Update marketing settings", { destructive: true, idempotent: true }),
  list_templates: read("List or get templates"),
  create_template: write("Create template", { destructive: false }),
  update_template: write("Update template draft", { destructive: true, idempotent: true }),
  delete_template: write("Delete template", { destructive: true, idempotent: true }),
  publish_template: write("Publish or revert template", { destructive: true }),
  duplicate_template: write("Duplicate template", { destructive: false }),
  render_template: read("Render template"),
  list_template_versions: read("List or get template versions"),
  list_template_folders: read("List or get template folders"),
  manage_template_folder: write("Create, rename or delete template folder", { destructive: true }),
  list_suppressions: read("List or get suppressions"),
  add_suppressions: write("Suppress addresses", { destructive: true, idempotent: true }),
  remove_suppressions: write("Remove suppressions", { destructive: true, idempotent: true }),

  validate_marketing_access: read("Validate marketing access"),
  list_subscribers: read("List subscribers"),
  get_subscriber: read("Get subscriber"),
  create_subscriber: write("Create subscriber", { destructive: true }),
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
