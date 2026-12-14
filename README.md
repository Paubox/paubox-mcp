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
- HIPAA-compliant communication
- Easy integration with AI assistants that support MCP
- Paubox-branded UI with official components and styling
- **Proxy support for custom endpoints** (development/testing)

## For Paubox Customers

You don't host or clone anything to use Paubox MCP — Paubox runs the server at `https://mcp.paubox.com/mcp`. Add it as a connector in your AI client, then click **Sign In with Paubox** and approve the connection in your Paubox account. Paubox creates an API key for that connection, so you don't need to copy one. You can also paste an existing API key instead. See [Connecting to AI Assistants](#connecting-to-ai-assistants) below for client-specific setup.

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
- **OAuth (recommended)**: Add the connector URL and a "Configure Paubox" page opens. Click **Sign In with Paubox** to approve the connection in your Paubox account, or paste an existing key under **Or use an API key**. Either way, the client stores a short-lived encrypted Bearer token and sends it on every future request. A pasted key is checked against the Paubox API when you submit the form, so typos or expired keys are caught immediately.

#### Sign In with Paubox

1. On the "Configure Paubox" page (`https://mcp.paubox.com/oauth/authorize`), click **Sign In with Paubox**. Sign in to Paubox if you aren't already.
2. On the approval page (`https://next.paubox.com/mcp/approval`), choose what the connection can do:
   - **Account**: shown only if you have more than one account
   - **Scopes**: any of Email API, Marketing and Forms. Full access is never granted.
   - **Domain**: **All Domains** or one sending domain
3. Click **Approve**, or **Cancel** to stop without connecting.

Only an admin of the account can approve. Other users are told to ask an admin.

Each approval creates a new API key named like "Claude (MCP), connected Dec 9, 2026 by Pat Lee". You can see and delete it in [Settings › API Keys](https://next.paubox.com/settings/api_keys); deleting it revokes that connection's access. Reconnecting creates another key and doesn't replace the old one, so delete keys you no longer use.

Sign-in works with claude.ai, Claude Desktop, ChatGPT, Cursor and Claude Code when it connects to the hosted server (`claude mcp add --transport http paubox https://mcp.paubox.com/mcp`).

#### Claude.ai — Claude Connectors (recommended)

1. Go to [claude.ai](https://claude.ai) and open **Settings → Connectors**
2. Click **Add custom connector**, name it Paubox, enter URL `https://mcp.paubox.com/mcp` and click **Add**
3. Click **Connect** on the new connector. A "Configure Paubox" page opens.
4. Click **Sign In with Paubox** and approve the connection (see [Sign In with Paubox](#sign-in-with-paubox)). Or, under **Or use an API key**, paste your key and click **Save**.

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

4. Save the file. Claude Desktop opens a browser window to the "Configure Paubox" page, where you click **Sign In with Paubox** or paste an API key.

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

> **Note:** When connecting via the `@paubox/mcp` npm package (Claude Code / stdio), the API key comes from the `PAUBOX_API_KEY` environment variable set at install time — `apiKey` is not required in any tool call. When connecting via the hosted HTTP server (`https://mcp.paubox.com/mcp`), the API key is resolved from the `x-paubox-api-key` header or the OAuth token. No tool takes an `apiKey` parameter. The [inbound sender rule tools](#inbound-sender-rules) are the exception to all of this: they run only on the hosted server, as the user signed in with **Sign In with Paubox**, and never use an API key.

### Tool annotations and permissions

Every tool carries MCP annotations: a `title`, plus `readOnlyHint` or `destructiveHint`, `idempotentHint` and `openWorldHint`. Clients use them for permissions. In Claude, the 35 read-only tools (every `list_`, `get_`, `check_`, `export_` and `validate_` tool) can run without asking, and the 16 destructive tools always ask first. The destructive tools are every send, schedule, reschedule or cancel, every delete, every update or archive of a live resource, and every inbound sender rule change. The 12 additive writes (creating, adding, copying, unarchiving, submitting, asking Paubox to verify a domain, or sending feedback) don't overwrite anything. The full table, with the reasoning, is in [`src/tool-annotations.ts`](src/tool-annotations.ts).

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

### Inbound sender rules

These tools manage the Inbound Security allow and block rules on the dashboard's **Inbound → Rulesets** page. **Hosted server only, and only through Sign In with Paubox:** they act as the signed-in user with that user's dashboard permissions in the connected account, never with an API key, so they aren't in the `@paubox/mcp` npm package. Without a Sign In with Paubox connection they answer with a reminder to reconnect that way. A read-only connection can list rules but not change them.

Each rule has a scope: `address` (one user's own mailbox; anyone can manage their own), `customer` (the whole account) or `domain` (one domain, by `domain_id`), both admin only. Paubox's own global rules also apply but aren't listed or editable here. A pattern is a sender address (`user@example.com`) or a wildcard (`*@example.com`). When several rules match a sender, the most specific pattern wins, and allow wins a tie.

- `list_sender_rules`: The rules, newest first, with paging (`page`, `items` up to 500), `search` (by pattern or who added the rule), and filters for `scope`, `action` and `domainId`. Admins see the whole account; other users see their own address's rules
- `create_sender_rules`: Add up to 1000 patterns with one `action` (`allow` or `block`) and `scope`. A domain rule needs `domainId`, the account's mail domain id as on an existing domain rule. Adding a pattern that has the opposite action at the same scope replaces that rule. Returns the patterns created, those that already existed, and those refused with the reason. Always asks first: a new rule changes which mail reaches people
- `update_sender_rule`: Change one rule's `action` or `pattern`, by `scope` and `id`. Always asks first
- `delete_sender_rules`: Delete up to 1000 rules by `scope` and `id`. Always asks first

**Example Usage:**
```
Block everything from *@spam-domain.com for the whole account, then show me our block rules
```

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
- `update_form`: Partially update a form — title, description, `formJson`, vanity URL, recipients, active status, or subscription list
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

### Paubox Email Marketing

These tools read and write Paubox Email Marketing data using the same `apiKey`
credential as the email tools — no extra scope is needed, but the account must
have Email Marketing provisioned. Run `validate_marketing_access` first if
another marketing tool reports that no marketing customer was found.

This tranche is read-only plus safe subscriber and list writes. Campaign
sending and bulk deletion are deliberately not exposed; they need their own
confirmation model first.

**Access and subscribers**

- `validate_marketing_access`: Confirm Email Marketing is provisioned and return the marketing customer profile (name, from_name, from_email, physical address, global unsubscribe setting)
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
updated in the same change.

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
| `PAUBOX_SIGN_IN_APPROVAL_URL` | No | The approval page on next.paubox.com (`https://next.paubox.com/mcp/approval` in production). When this and `PAUBOX_IAM_URL` are both set, the authorize page offers **Sign In with Paubox** above the API key form; otherwise it shows only the key form. |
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
