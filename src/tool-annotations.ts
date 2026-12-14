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

  // Inbound Security sender rules (hosted only: they need a connection token).
  list_sender_rules: read("List inbound sender rules"),
  // Even an added rule changes which mail reaches people, so every write asks.
  create_sender_rules: write("Add inbound sender rules", { destructive: true, idempotent: true }),
  update_sender_rule: write("Update inbound sender rule", { destructive: true, idempotent: true }),
  delete_sender_rules: write("Delete inbound sender rules", { destructive: true, idempotent: true }),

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
