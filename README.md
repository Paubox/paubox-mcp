# Official Paubox MCP Server

This is the official Model Context Protocol (MCP) server for Paubox Email API, designed to be hosted by Paubox and used by customers with their own API credentials.

## Overview

This MCP server enables AI assistants to send secure, HIPAA-compliant emails through the Paubox Email API and to retrieve and submit Paubox Forms. Users provide their own API key per session, ensuring security and multi-tenant support.

## Features

- Send secure emails with optional encryption
- Check email delivery status
- Retrieve Paubox Form metadata and field schemas
- Submit Paubox Form responses (with optional file attachments)
- Manage Paubox Forms — create, update, archive, copy, list submissions, and export data (requires a scoped API key)
- Email API marketing — contacts, segments, topics, events, broadcasts, automations, imports, exports, templates and suppressions
- HIPAA-compliant communication
- Easy integration with AI assistants that support MCP
- Paubox-branded UI with official components and styling
- **Proxy support for custom endpoints** (development/testing)

## For Paubox Customers

You don't host or clone anything to use Paubox MCP — Paubox runs the server at `https://mcp.paubox.com/mcp`. Add it as a connector in your AI client, then sign in to Paubox and approve the connection. Paubox creates an API key for that connection, so you don't need to copy one. See [Connecting to AI Assistants](#connecting-to-ai-assistants) below for client-specific setup.

The rest of this README covers self-hosting and local development.

## Pointing at Another Paubox Environment

The hosted server calls `https://api.paubox.com` by default. Set `PAUBOX_API_BASE_URL` to use another environment; every client (email, forms, marketing, webhooks, and the key check on the authorize page) builds its URL from it.

```bash
# Local development against a mock or local gateway
PAUBOX_API_BASE_URL=http://localhost:8080

# Staging
PAUBOX_API_BASE_URL=https://api.staging.paubox.net

# pauboxlab staging: the Email API is served under /emailapi, and forms,
# marketing and webhooks are not deployed there yet
PAUBOX_API_BASE_URL=https://api.stg.pauboxlab.com/emailapi
```

Staging resolves to a private address, so it is reachable only from the Paubox network or VPN. Its certificate is issued by Paubox's internal certificate authority, which Node does not trust by default: point `NODE_EXTRA_CA_CERTS` at that CA's PEM file. Keys only work in the environment that issued them, so use a key created in that environment's dashboard.

The stdio package (`npx @paubox/mcp`) always calls production.

## Styling & Components

This project uses Paubox's official design system:

- **Brand Colors**: Implements Paubox's official color palette
- **Logo**: Features the official Paubox logo
- **Typography**: Uses Paubox's design tokens and spacing

### Color System

The application uses Paubox's official color palette:
- **Primary (Blue)**: `#2E70FF` - Main brand color
- **Success (Green)**: `#0EA472` - Success states
- **Warning (Yellow)**: `#FFCA2F` - Warning states  
- **Danger (Red)**: `#E02D3C` - Error states
- **Neutral (Gray)**: Various shades for text and backgrounds

### Components

Available Paubox components include:
- Buttons with various styles and states
- Cards with branded headers and content areas
- Alerts for notifications and warnings
- Typography components
- Form inputs and controls

### Connecting to AI Assistants

The API key is set on the connection, never passed in a tool call, so it doesn't travel through the AI model's context. There are two ways to provide it on the hosted server, in resolution priority order:

- **Custom connector headers** (highest priority): Set `x-paubox-api-key` as a custom request header on the connector. Some MCP clients expose this in Advanced Settings when adding a custom connector.
- **OAuth (recommended)**: Add the connector URL and connect. Your browser goes straight to Paubox, where you sign in and approve the connection. The client stores a short-lived encrypted Bearer token and sends it on every future request. The hosted server no longer accepts a pasted API key; to use a key you already have, set the `x-paubox-api-key` header or use the `@paubox/mcp` npm package.

#### Sign In with Paubox

1. Connect from your AI client. Your browser opens Paubox's approval page; sign in to Paubox if you aren't already.
2. On the approval page (`https://next.paubox.com/mcp/approval`), choose what the connection can do:
   - **Account**: shown only if you have more than one account
   - **Scopes**: any of Email API, Marketing and Forms. Full access is never granted.
   - **Domain**: **All Domains** or one sending domain
3. Click **Approve**, or **Cancel** to stop without connecting.

Only an admin of the account can approve. Other users are told to ask an admin.

Each approval creates an authorized app: an API key for that connection, with the scopes and domain you approved. Authorized apps are listed under [Settings › Authorized Apps](https://next.paubox.com/settings/authorized_apps), not on the API Keys page; **Revoke** there ends that connection's access. Reconnecting creates another one and doesn't replace the old one, so revoke the ones you no longer use.

- **Tools follow the scopes you approved.** A connection lists exactly the tools its approved scopes cover: Email API lists the email, domain, receiving, paubox.toml and webhook tools and the Email API marketing tools; Marketing lists the Email API marketing tools and the legacy marketing tools; Forms lists the forms management and webhook tools. If Paubox can't say which scopes you approved when you connect, the connection starts with only the tools that need no key, and the rest appear at the next refresh, within an hour. Adding and deleting a sending domain need a full-access key, which sign-in never grants. `get_form`, `submit_form` and `submit_feedback` are always listed. A key set with the `x-paubox-api-key` header, or given to the stdio package, lists every tool.
- **Disconnecting can revoke the key.** If your client revokes its token when it disconnects (at `/oauth/revoke`, advertised as `revocation_endpoint`), the server asks Paubox to revoke that connection and delete its key.
- **A deleted key ends the connection.** Access tokens last an hour, and each refresh checks the key with Paubox; once it's deleted, the client is asked to sign in again. If Paubox can't be reached, the refresh still succeeds with the scopes the connection already had, and the check runs at the next one.

Sign-in works with claude.ai, Claude Desktop, ChatGPT, Cursor and Claude Code when it connects to the hosted server (`claude mcp add --transport http paubox https://mcp.paubox.com/mcp`).

#### Claude.ai — Claude Connectors (recommended)

1. Go to [claude.ai](https://claude.ai) and open **Settings → Connectors**
2. Click **Add custom connector**, name it Paubox, enter URL `https://mcp.paubox.com/mcp` and click **Add**
3. Click **Connect** on the new connector. Paubox's approval page opens.
4. Sign in to Paubox and approve the connection (see [Sign In with Paubox](#sign-in-with-paubox)).

Claude stores the resulting token securely and sends it automatically on every request. You never need to include credentials in your prompts.

#### Claude Code

Install once with your API key — no credential prompts afterward:

```bash
claude mcp add paubox \
  -e PAUBOX_API_KEY=your_api_key \
  -- npx @paubox/mcp@latest
```

Claude Code spawns the package locally and injects the API key as an environment variable. All tools — email, forms, and forms management — work without passing credentials in each call.

#### Claude Desktop

1. Open Claude Desktop and navigate to **Settings**
2. Under the **Developer** tab, tap **Edit Config**
3. Add this configuration:

```json
{
  "mcpServers": {
    "paubox": {
      "url": "https://mcp.paubox.com/mcp"
    }
  }
}
```

4. Save the file. Claude Desktop opens a browser window to Paubox's approval page, where you sign in and approve the connection.

#### Cursor (for local testing)

Add to `.cursor/mcp.json`:
```json
{
  "mcpServers": {
    "paubox": {
      "url": "https://mcp.paubox.com/mcp"
    }
  }
}
```

## Available Tools

> **Note:** When connecting via the `@paubox/mcp` npm package (Claude Code / stdio), the API key comes from the `PAUBOX_API_KEY` environment variable set at install time — `apiKey` is not required in any tool call. When connecting via the hosted HTTP server (`https://mcp.paubox.com/mcp`), the API key is resolved from the `x-paubox-api-key` header or the OAuth token. No tool takes an `apiKey` parameter.

### Tool annotations and permissions

Every tool carries MCP annotations: a `title`, plus `readOnlyHint` or `destructiveHint`, `idempotentHint` and `openWorldHint`. Clients use them for permissions. In Claude, the 79 read-only tools (every `list_`, `get_`, `check_`, `export_` and `validate_` tool, plus the segment and broadcast previews, template rendering and the paubox.toml pull and plan) can run without asking, and the 46 destructive tools always ask first. The destructive tools are every send, schedule, reschedule or cancel, every delete, every update or archive of a live resource, publishing or reverting a template, creating or starting a contact import, and stopping an automation. The 31 additive writes (creating, adding, copying, unarchiving, submitting, asking Paubox to verify a domain, or sending feedback) don't overwrite anything. The full table, with the reasoning, is in [`src/tool-annotations.ts`](src/tool-annotations.ts).

### validate_credentials

Confirms that a Paubox API key is present and correctly formatted.

**Parameters:** none. It checks the API key set on the connection.

**Example Usage:**
\`\`\`
Validate my Paubox credentials
\`\`\`

### send_secure_email

Sends a secure email using your Paubox API key.

**Parameters:**
- `from`: Sender email address (string, required)
- `to`: Recipient email addresses (array, required)
- `subject`: Email subject (string, required)
- `message`: Email content (string, required). Plain text; blank lines become paragraphs and single newlines become line breaks in the HTML version. Bare URLs are made clickable.
- `html`: HTML body (string, optional). Used verbatim as the `text/html` part when provided; `message` is still sent as the `text/plain` fallback. Omit it to have `message` rendered to HTML automatically.
- `cc`: CC recipients (array, optional)
- `bcc`: BCC recipients (array, optional)
- `forceSecureNotification`: Force secure notification (boolean, optional)
- `attachments`: File attachments (array, optional). Each item is `{ fileName, contentType, content }` where `content` is the base64-encoded file. 25 MB total limit across all attachments.
- `idempotencyKey`: Makes the send safe to retry (string, optional; 1-255 printable ASCII characters, no spaces). Sent as the `Idempotency-Key` header. Calling again with the same key returns the original Source Tracking ID instead of sending a second email, so an agent that retries after a timeout can't double-send. Use a key derived from the task, such as `<workflowId>-<contactId>-<step>`; the same key with different content is rejected.
- `externalId`: The recipient's record ID in your own system, such as a CRM contact ID (string, optional; up to 255 characters). Returned by `check_email_status`. Must not contain PHI.

`schedule_email` accepts the same parameters (including `attachments`) plus an ISO 8601 `scheduledAt`. It does not take `idempotencyKey` or `externalId` yet.

**Example Usage:**
\`\`\`
Send a secure email from "doctor@clinic.com" to "patient@example.com" with subject "Test Results" and message "Your results are ready."
\`\`\`

### check_email_status

Checks the delivery status of a sent email.

**Parameters:**
- `sourceTrackingId`: Tracking ID from sent email (string, required)

**Example Usage:**
\`\`\`
Check the status of email with tracking ID "abc123"
\`\`\`

### get_form

Retrieves metadata and the field schema for a Paubox Form. No API credentials required.

**Parameters:**
- `formId`: UUID of the Paubox Form (string, required)

**Returns:** id, title, description, field definitions (`form_json`), active status, signable flag, submission count, and timestamps.

**Example Usage:**
\`\`\`
Get the form schema for Paubox form "550e8400-e29b-41d4-a716-446655440000"
\`\`\`

### submit_form

Submits a response to a Paubox Form. No API credentials required.

**Parameters:**
- `formId`: UUID of the Paubox Form (string, required)
- `formData`: Key-value pairs matching the form's field schema (object, required)
- `attachments`: Optional file attachments (array of `{ name, content }` where `content` is base64-encoded)

**Example Usage:**
\`\`\`
Submit form "550e8400-e29b-41d4-a716-446655440000" with first_name "Jane", last_name "Smith", and email "jane@example.com"
\`\`\`

### Sending domains

These tools manage the domains the account sends email from, the same domains as Settings → Domains in the Paubox dashboard. They use the same `apiKey` as the email tools. **Adding and removing a domain need a full-access API key**; the others work with any Email API key, and a key limited to one domain only sees that domain.

- `list_sending_domains`: The account's sending domains with their status: `not_started`, `pending`, `verified` or `failed`
- `add_sending_domain`: Add a domain (`name`) and return the DNS records to publish: DKIM (Paubox generates the key; it also proves ownership), SPF, and a recommended DMARC record. Adding a domain that's already on the account returns it again with `created: false`
- `get_sending_domain`: One domain by `id`, with each record's status. A failing record has a `failure_reason` (`record_not_found`, `value_mismatch`, `spf_missing_include`, `multiple_spf_records`) and the values Paubox found in DNS (`observed`)
- `verify_sending_domain`: Ask Paubox to check the records. Returns at once with the domain `pending`; the check runs within about a minute, so follow up with `get_sending_domain`
- `delete_sending_domain`: Remove a domain by `id`. Paubox stops signing its mail at once. Always asks first

**Example Usage:**
\`\`\`
Add mail.clinic.com as a sending domain and tell me which DNS records to publish
\`\`\`

### Account as code: paubox.toml

These tools read and write the account's setup as `paubox.toml`, the same file `paubox config pull` / `diff` / `push` use in the [Paubox CLI](https://github.com/Paubox/paubox-cli). Agents work better editing a file in the repository than clicking through a dashboard, and every change becomes a reviewable diff. The file covers sending domains (with the DNS records Paubox expects), webhooks, receiving domains and mailboxes, dynamic templates and forms. A server can't reach your disk, so the tools take and return `files`: a map of path → content holding `paubox.toml` plus a `.hbs` file per template and a `.json` file per form definition.

- `pull_project_config`: The account as `files`, ready to write to the repository. Pass `current_toml` to refresh an existing file: the refresh keeps the sections it manages, the file paths it chose and its local-only settings. Read-only
- `plan_project_config`: What applying `files` would change: `changes`, `unmanaged` (on the account, not in the file; kept unless `prune`), `warnings`, `errors` (problems that block an apply), and a `plan_id`. Changes nothing. Read-only
- `apply_project_config`: Apply the plan. Takes the same `files` and `prune` plus the `plan_id`; if the files **or the account** changed since the plan, nothing is applied and the new plan comes back for review. A new webhook's signing secret appears once in the result. If a change fails, the result lists what was already applied. Always asks first

Templates are matched by `id`, because an account can hold several templates with the same name; leave `id` out for a new one. Listing forms needs a key with the `forms` scope or full access; with a plain Email API key, `forms` comes back under `skipped`.

The rules: a section left out of `paubox.toml` is not managed at all; nothing is deleted unless `prune` is true (forms are archived, not deleted); and anything an apply can tell in advance would fail part-way blocks it whole. Mailbox passwords are `env(VAR_NAME)` and never literal. The stdio package reads them from its own environment; the hosted server can't see yours, so a new mailbox with a password is a plan error that points at `create_receiving_mailbox`.

**Example Usage:**
\`\`\`
Pull our Paubox config into paubox.toml, turn off the staging webhook, and show me the plan before applying it
\`\`\`

### Paubox Forms management

The following tools manage forms and their submissions. Unlike `get_form` and `submit_form` (which remain credential-free), they require a **scoped Paubox API key** carrying the `forms` scope, sent as a Bearer token. This reuses the existing `apiKey` credential — via OAuth, the `x-paubox-api-key` header, or the `PAUBOX_API_KEY` env var on stdio. Scoped API keys are managed in the Paubox admin dashboard.

- `list_forms`: List a customer's forms with search, sorting, archived/active filters, and pagination (`customerId` defaults to the API key's customer)
- `create_form`: Create a new form from a title, field schema (`formJson`), and `customerId`, with optional description, HTML/CSS, notification recipients, and signable settings
- `update_form`: Partially update a form — title, description, `formJson`, vanity URL, recipients, active status, or legacy subscription list (`subscriptionListId`, for the legacy Marketing API; link a form to a segment with `link_form_to_segment` instead)
  - `formJson` is `{"body": [components]}` in the dashboard builder's format, with snake_case property keys (what the dashboard stores; camelCase keys are converted). Both tools fill in the builder's default properties, missing component ids and a Submit button, because pb_rforms only checks component types and a form missing builder properties crashes the dashboard editor
- `archive_form` / `unarchive_form`: Archive a form (deactivates it) or restore it
- `copy_form`: Duplicate an existing form under a new title
- `get_form_stats`: Active form count, total submissions, and submissions in the last 7 days
- `list_form_submissions`: List a form's submissions with parsed field data, submitter email, and attachment info
- `export_submissions_csv`: Export a form's submissions (or a single submission) as CSV
- `export_submission_pdf`: Export a single submission as a base64-encoded PDF

With an `apiKey` available, `get_form` also uses the authenticated API, so inactive and archived forms become retrievable.

**Example Usage:**
\`\`\`
List the active forms for customer 1234, then show me the submissions for the intake form
\`\`\`

### Email API marketing

Contacts, segments, topics, events, broadcasts, automations, imports, exports,
templates, suppressions, settings and the audit log, on the Paubox Email API at
`https://api.paubox.com/v1/email`. They use the same API key as the email
tools; a key with the `email_api` or `marketing` scope works.

Conventions:

- Creates and updates return `{object, id}`; deletes return `{object, id, deleted: true}`.
- Lists return `{object: "list", has_more, data}`, newest first. Page with `limit` (1-100, default 20) and `after` (the last id you have) or `before` (the first id you have).
- Errors come back as `Failed to <action>: Paubox Email API error (HTTP <status>, <name>): <message>`; `name` is the stable code, such as `not_found`, `conflict` or `validation_error`.
- Contacts are addressed by UUID or email, templates by UUID or alias, event definitions by UUID or name, suppressions by UUID or email.

Sending is always draft, then audience, then send: `create_broadcast` makes a draft, `get_broadcast_audience` counts who would get it, and `send_broadcast` needs that count as `expected_recipients_count`, so Paubox refuses the send (409) if the audience has grown more than 5% since it was approved. A physical address in settings (`update_marketing_settings`) is required before sending a broadcast or enabling an automation.

**Contacts**

- `list_contacts`: List contacts; filter by `segment_id`, email `search`, `status`, or `deleted: true` for restorable soft-deleted contacts
- `create_contact`: Create a contact with optional properties, static `segments` and `topics`
- `get_contact`: Get a contact by UUID or email, with its properties
- `update_contact`: Update a contact; `properties` merges and `null` clears a key
- `delete_contact`: Soft-delete a contact, restorable for 30 days
- `restore_contact`: Restore a soft-deleted contact
- `list_contact_segments`: The segments a contact belongs to
- `add_contact_to_segment` / `remove_contact_from_segment`: Static segment membership
- `list_contact_topics` / `update_contact_topics`: A contact's topic subscriptions (`opt_in` / `opt_out`)
- `list_contact_activity`: A contact's events, emails, opens and clicks
- `get_contact_engagement`: Delivered, opened and clicked over the last 90 days
- `list_contact_consent_history`: Every unsubscribe and topic choice for the contact's email

**Contact properties**

- `list_contact_properties`, `create_contact_property`, `get_contact_property`, `update_contact_property`, `delete_contact_property`: Typed property definitions (`string`, `number`, `boolean`, `date`) with labels and fallback values

**Contact imports**

- `create_contact_import`: Pass `csv` (the file's text) to import in one call, or `file_name`, `content_type` and `size_bytes` for a presigned upload of a large file
- `preview_contact_import`: Headers, sample rows and a suggested column map for an uploaded file
- `start_contact_import`: Start an uploaded or stopped import with a column map
- `get_contact_import`, `list_contact_imports`: Status, counts and the failed rows link

**Segments**

- `list_segments`, `get_segment`, `create_segment`, `update_segment`, `delete_segment`: Static segments, or dynamic ones defined by a filter
- `preview_segment`: Count and sample the contacts a filter matches, without saving it
- `get_segment_metrics`: Contacts, subscribers and unsubscribers, overall or per segment
- `list_segment_contacts`: A segment's contacts
- `link_form_to_segment` / `unlink_form_from_segment`: Add each submission of a Paubox Forms form to a static segment (replaces a form's legacy subscription list)

**Topics**

- `list_topics`, `create_topic`, `get_topic`, `update_topic`, `delete_topic`: Subscription categories with a default subscription and visibility

**Events**

- `list_events`, `create_event`, `get_event`, `update_event`, `delete_event`: Event definitions with optional typed schemas, plus the read-only system catalog
- `send_event`: Send an event for a contact (`contact_id` or `email`) or a whole segment; starts matching automations

**Broadcasts**

- `list_broadcasts`, `get_broadcast`, `create_broadcast`, `update_broadcast`, `delete_broadcast`, `duplicate_broadcast`: Drafts and their history
- `get_broadcast_audience`: Who would receive a draft or scheduled broadcast now
- `preview_broadcast`: Render a broadcast for a contact or the fallbacks; nothing is sent
- `send_test_broadcast`: Send a test to up to 5 addresses
- `send_broadcast`: Send now or at `scheduled_at` (an RFC 3339 time or `in 2 hours`), with `expected_recipients_count`
- `cancel_broadcast`: A scheduled broadcast goes back to draft; a sending one stops
- `get_broadcast_metrics`: Counts and rates over a date range, per period, broadcast or domain
- `list_broadcast_recipients`: Recipients by event type (`delivered`, `opened`, `clicked`, `bounced`, ...)
- `list_broadcast_clicked_links`: Links by human clicks

**Automations**

- `list_automations`, `get_automation`, `create_automation`, `update_automation`, `delete_automation`, `duplicate_automation`: Graphs of keyed steps and connections; created disabled, enabled with `update_automation` `status: "enabled"`
- `stop_automation`: Stop new runs; `cancel_runs` cancels open runs too
- `list_automation_runs`, `get_automation_run`: Runs and their steps
- `get_automation_metrics`: Run counts, step timing and send-step email metrics

**Exports and audit log**

- `create_export`, `get_export`, `list_exports`: Background CSV exports of contacts, broadcast recipients, analytics or reports; `get_export` returns a 15-minute download link
- `list_audit_log`: Who changed what, filtered by actor, action, resource and date

**Settings**

- `get_marketing_settings`, `update_marketing_settings`: Business details and physical address, sending defaults, unsubscribe page branding and auto-pause thresholds

**Templates and suppressions**

- `list_templates`, `get_template`, `create_template`, `update_template`, `delete_template`, `duplicate_template`: Email API templates, the ones broadcasts and automations send
- `publish_template`, `revert_template`, `list_template_versions`, `get_template_version`: Published versions
- `render_template`: Render published or draft content with variables
- `list_template_folders`, `create_template_folder`, `get_template_folder`, `update_template_folder`, `delete_template_folder`: Template folders
- `list_suppressions`, `create_suppression`, `get_suppression`, `delete_suppression`: Addresses the Email API never sends to
- `add_suppressions` / `remove_suppressions`: Up to 100 at a time

**Example Usage:**
\`\`\`
Create a segment of contacts on the pro plan, draft a broadcast to it from news@example.com, and tell me how many people it would reach
\`\`\`

\`\`\`
Which broadcast last month had the best click rate, and which links did people click?
\`\`\`

### Legacy Marketing API (deprecated)

These tools call the legacy Marketing API (`https://api.paubox.com/v1/marketing`),
which retires on 2027-01-31. Each one's description names its replacement among
the Email API marketing tools above; use those for new work. They use the same
API key as the email tools, and answer that no legacy Marketing account is
associated with the key when the account has none.

| Legacy tool | Replacement |
| --- | --- |
| `validate_marketing_access` | `get_marketing_settings` |
| `list_subscribers` | `list_contacts` |
| `get_subscriber` | `get_contact` |
| `create_subscriber` | `create_contact` |
| `update_subscriber` | `update_contact` |
| `get_subscribed_count` | `get_segment_metrics` |
| `list_marketing_lists`, `list_subscription_lists`, `list_dynamic_lists` | `list_segments` |
| `create_subscription_list` | `create_segment` |
| `list_subscriber_custom_fields` | `list_contact_properties` |
| `list_campaign_sends` | `list_broadcasts` |
| `list_campaign_deliveries` | `list_broadcast_recipients` |
| `get_campaign_analytics` | `get_broadcast_metrics` |
| `get_marketing_bulk_job` | `get_contact_import` or `get_export` |

**Access and subscribers**

- `validate_marketing_access`: Return the legacy Marketing customer profile for this key (name, from_name, from_email, physical address, global unsubscribe setting)
- `list_subscribers`: List subscribers with full-text search, scoping to a subscription or dynamic list, ordering, and pagination; omit `subscriptionListId` to search the default "All contacts" list
- `get_subscriber`: Retrieve one subscriber by UUID, with custom field values and list memberships
- `create_subscriber`: Add a subscriber (email or phone required); always joins "All contacts", updates rather than duplicates an existing match, and auto-creates unknown custom field names
- `update_subscriber`: Partially update a subscriber by UUID; omitted fields stay unchanged
- `get_subscribed_count`: Count currently subscribed (not unsubscribed, not deleted) contacts on a list
- `list_subscriber_custom_fields`: Discover which custom field names `create_subscriber` and `update_subscriber` can set

**Audiences**

- `list_marketing_lists`: All audiences — static subscription lists and filter-based dynamic lists — in one view with subscriber counts
- `list_subscription_lists`: Static lists with their UUIDs, subscriber counts, and which is the default "All contacts" list. These IDs are what `subscriptionListId` expects elsewhere
- `create_subscription_list`: Create a new empty subscription list and return its UUID
- `list_dynamic_lists`: Filter-based segments with their UUIDs, filter definitions, and subscriber counts

**Campaigns and reporting**

- `list_campaign_sends`: Each time a marketing email went out to a list, with per-send delivered / viewed / clicked / bounced / unsubscribed counts
- `list_campaign_deliveries`: One row per recipient per campaign; scope with `campaignMailingId` or `campaignMailingSendId`
- `get_campaign_analytics`: Run one of five reports — `campaign_mailing_sends_table`, `campaign_mailing_send_totals`, `campaign_mailing_deliveries_table`, `subscribers_by_tracking_link`, `tracking_links_by_unique_link`
- `get_marketing_bulk_job`: Check progress of an async bulk job; bulk imports and CSV exports return a job ID (`jid`/`bid`) instead of a result

**Example Usage:**
\`\`\`
Which campaign send last month had the worst click rate, and who clicked the pricing link?
\`\`\`

### submit_feedback

Report a problem with Paubox's tools or docs straight to the Paubox team: a docs page that was wrong or missing, a tool that failed or behaved unexpectedly, a setup step the agent got stuck on, or a missing capability. Needs no API key, so it works even when credentials are the problem. Returns a `pbfb-` feedback ID.

**Parameters:**
- `category`: one of `docs`, `bug`, `tool`, `setup`, `feature`, `other`
- `message`: what was tried, what was expected and what happened (10 to 2000 characters)
- `tool` (optional): the tool the feedback is about
- `doc_url` (optional): the docs page it is about; query strings are dropped
- `request_id` (optional): the `Paubox request ID` (`pbmcp-…`) from a failed call
- `error_code` (optional): the error code or HTTP status
- `agent` (optional): the client or agent name, e.g. `claude-code`

**PHI:** never put PHI in feedback. Email addresses, phone numbers, SSNs, dates, long digit runs, tokens and URL query strings are redacted before anything leaves the client and again on the server, but names and clinical details in prose cannot be caught by pattern. The stdio package and [`paubox-cli`](https://github.com/Paubox/paubox-cli)'s `paubox feedback` post the same payload to `https://mcp.paubox.com/api/feedback` (override with `PAUBOX_FEEDBACK_URL`); the hosted server delivers it as a Paubox secure email to the team's `agent-feedback@paubox.com` inbox.

**Example Usage:**
\`\`\`
That docs page was wrong about the auth header. Send Paubox feedback about it.
\`\`\`

## Keeping the tool list honest

`tools.json` is the manifest of every tool this server exposes. A test in
`__tests__/mcp-server.test.ts` calls `tools/list` and asserts the live set
matches it exactly, so adding or removing a tool fails CI until the manifest is
updated in the same change. That test connects with the `x-paubox-api-key`
header, which carries no scopes, so it sees the full set; a signed-in
connection lists only the tools its key's scopes allow.

A new tool also needs a scope rule in `TOOL_SCOPES` (`lib/tool-scopes.ts`):
the scopes any one of which can use it, or none for a credential-free tool.
Registration throws for a tool with no rule, and
`__tests__/authorized-app-keys.test.ts` checks the table names exactly the
tools in `tools.json`.

A new tool also needs an entry in `TOOL_ANNOTATIONS` (`src/tool-annotations.ts`).
Registration throws for a tool with no entry, so the server won't start and
`__tests__/tool-annotations.test.ts` fails until the tool is deliberately
classified as read-only, additive or destructive.

When you update `tools.json`, update these too:

- `README.md` — the Available Tools section above
- `mcp-server/tools.mdx` in [`Paubox/pb_mintlify`](https://github.com/Paubox/pb_mintlify), which publishes to [docs.paubox.com/mcp-server/tools](https://docs.paubox.com/mcp-server/tools)

## Security & Compliance

- **HIPAA Compliant**: All emails are sent through Paubox's HIPAA-compliant infrastructure
- **Credential Security**: API credentials are never stored or logged
- **Encrypted Transit**: All communications use HTTPS/TLS encryption
- **Audit Trail**: Email sending and status checking activities are logged (without credentials)

## Support

For technical support or API access questions, contact Paubox support at support@paubox.com.

## Development

### Environment variables

Copy `.env.example` to `.env.local` and fill in the required value:

```bash
cp .env.example .env.local
```

| Variable | Required | Description |
|----------|----------|-------------|
| `JWT_SECRET` | Yes | Signing secret for OAuth tokens. Generate with: `openssl rand -base64 32` |
| `PAUBOX_API_BASE_URL` | No | Paubox API base. Defaults to `https://api.paubox.com`. See [Pointing at Another Paubox Environment](#pointing-at-another-paubox-environment). |
| `PAUBOX_SIGN_IN_APPROVAL_URL` | No | The approval page on next.paubox.com (`https://next.paubox.com/mcp/approval` in production). When this and `PAUBOX_IAM_URL` are both set, `/oauth/authorize` sends the browser straight to the approval page and refuses a pasted key; otherwise it shows a paste-a-key form (local development). |
| `PAUBOX_IAM_URL` | No | IAM base URL, where the sign-in code is redeemed for a new API key. Needs AWS credentials in the Paubox AWS account (the ECS task role in production). |
| `PAUBOX_API_KEY` | No | Local-dev fallback. Honored only when `NODE_ENV !== 'production'` and no OAuth token or `x-paubox-*` headers are present. Deliberately ignored in production to prevent cross-user credential bleed. |
| `PAUBOX_FEEDBACK_API_KEY` | For feedback | API key of the account that sends agent feedback emails. Without all three `PAUBOX_FEEDBACK_*` variables, `/api/feedback` and `submit_feedback` answer "unavailable" instead of dropping feedback. |
| `PAUBOX_FEEDBACK_FROM` | For feedback | A sender address verified on that account, e.g. `agent-feedback-bot@paubox.com`. Keep it distinct from the destination |
| `PAUBOX_FEEDBACK_TO` | For feedback | Comma-separated inbox(es) that receive agent feedback. Production uses `agent-feedback@paubox.com`, a Google Group, so recipients can change without a redeploy |

### Testing

Run the test suite:
```bash
pnpm test
```

### Building

Build for production:
```bash
pnpm build
```

### Deployment

This project uses GitHub Actions for automated deployment to AWS ECR with three distinct deployment workflows:

#### Deployment Workflows

1. **Staging Deployment** (`.github/workflows/deploy-staging.yml`)
   - **Trigger**: Pushes to `develop` branch and pull requests to `develop`
   - **Purpose**: Builds and pushes Docker images to staging ECR for testing
   - **Repository**: `paubox-mcp-server-staging`
   - **Tags**: Git SHA, branch name, PR number, and `latest` for develop branch

2. **Production Deployment** (`.github/workflows/deploy-prod.yml`)
   - **Trigger**: Pull request merges to `main` branch
   - **Purpose**: Automatically deploys approved changes to production
   - **Repository**: `paubox-mcp-server-production`
   - **Tags**: Git SHA and `latest`
   - **Process**: Builds Docker image directly from source code

3. **Hotfix Deployment** (`.github/workflows/deploy-hotfix.yml`)
   - **Trigger**: Manual workflow dispatch
   - **Purpose**: Emergency deployments and urgent fixes
   - **Repository**: `paubox-mcp-server-production`
   - **Use Cases**: Critical bug fixes, security patches, rollbacks

#### GitHub Secrets

The deployment workflows use the following secrets configured at the organization level:

1. **AWS_GITHUB_ACTIONS_ACCESS_KEY_ID**: AWS access key ID
2. **AWS_GITHUB_ACTIONS_SECRET_ACCESS_KEY**: AWS secret access key

These credentials have permissions to:
- Push to staging ECR repository: `285263271540.dkr.ecr.us-west-2.amazonaws.com/paubox-mcp-server-staging`
- Push to production ECR repository: `285263271540.dkr.ecr.us-west-2.amazonaws.com/paubox-mcp-server-production`
- Authenticate with ECR

#### Deployment Process

**Staging Flow:**
1. Code pushed to `develop` branch or PR created
2. GitHub Actions builds Docker image
3. Image pushed to staging ECR with appropriate tags
4. Available for testing and validation

**Production Flow:**
1. PR merged to `main` branch
2. GitHub Actions automatically builds production Docker image
3. Image pushed to production ECR with git SHA and latest tags
4. Ready for production deployment

**Hotfix Flow:**
1. Manual workflow trigger
2. Builds and deploys specific code version
3. Bypasses normal PR process for urgent situations

#### Manual Deployment

To deploy a feature branch manually to staging:
1. Go to the **Actions** tab in GitHub
2. Select **Deploy to Staging** workflow
3. Click **Run workflow**
4. Enter the branch name you want to deploy
5. Click **Run workflow**

For production hotfixes:
1. Go to the **Actions** tab in GitHub
2. Select **Deploy Hotfix** workflow
3. Click **Run workflow**
4. Follow the workflow prompts

### Styling

The project uses a hybrid approach:
- **Tailwind CSS**: For layout and responsive design
- **Paubox Colors**: Official brand colors via `lib/paubox-colors.ts`
- **Component Styling**: Inline styles for Paubox-specific theming

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

Copyright © 2026 Paubox, Inc.
## 💬 Community & support

Questions, ideas, or want to share what you built? Join the **[Paubox Community](https://github.com/Paubox/community/discussions)** — the single home for discussions across every Paubox SDK and API.

🔐 Found a security issue? Email **devops@paubox.com** — please don't post it publicly.
