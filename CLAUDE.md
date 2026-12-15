# Paubox MCP Server

## After making changes

Always run the linter after editing any file:

```bash
pnpm lint
```

Fix any errors before considering the task complete.

If you added, removed, or renamed a tool, update `tools.json` and the tool's
scope rule in `lib/tool-scopes.ts` in the same
change — `__tests__/mcp-server.test.ts` asserts the live `tools/list` matches it
exactly and will fail CI otherwise. Add the tool to `TOOL_ANNOTATIONS` in
`src/tool-annotations.ts` too, with a `title` and the right
`readOnlyHint`/`destructiveHint`: `registerAnnotatedTools` throws at startup for an
unclassified tool, and the Anthropic Connectors Directory rejects tools without
annotations. Sends, deletes and overwrites are destructive (Claude always asks
first); reads are read-only (they run without asking). Then update the tool docs in both places:

- `README.md`, under Available Tools
- `mcp-server/tools.mdx` in [`Paubox/pb_mintlify`](https://github.com/Paubox/pb_mintlify), which publishes to https://docs.paubox.com/mcp-server/tools

The docs site lives in a different repo, so a tool shipped here is undocumented
until that second PR lands. Skipping it is how the published page drifted to 5
of 30 tools (PPD-9020).

## Local development

Copy `.env.example` to `.env.local` and set `JWT_SECRET` before running the dev server:

```bash
cp .env.example .env.local
# edit .env.local and set JWT_SECRET to a random 32+ char string
# generate one with: openssl rand -base64 32
pnpm dev
```

`JWT_SECRET` is required for the OAuth credential flow (`/oauth/authorize`, `/oauth/token`). The server starts without it, but OAuth endpoints will return 500 until it is set.

## Architecture notes

- **MCP tools (HTTP server)**: `app/[transport]/route.ts` — three email tools (`validate_credentials`, `send_secure_email`, `check_email_status`), two credential-free forms tools (`get_form`, `submit_form`), ten forms management tools (`list_forms`, `create_form`, `update_form`, `archive_form`, `unarchive_form`, `copy_form`, `get_form_stats`, `list_form_submissions`, `export_submissions_csv`, `export_submission_pdf`), the Email API marketing tools registered by `registerEmailMarketingTools` (see below), and fifteen deprecated legacy marketing tools (`validate_marketing_access`, `list_subscribers`, `get_subscriber`, `create_subscriber`, `update_subscriber`, `get_subscribed_count`, `list_marketing_lists`, `list_subscription_lists`, `create_subscription_list`, `list_dynamic_lists`, `list_subscriber_custom_fields`, `list_campaign_sends`, `list_campaign_deliveries`, `get_campaign_analytics`, `get_marketing_bulk_job`)
- **Agent feedback**: `submit_feedback` (both builds) and `POST /api/feedback` (hosted, no API key, rate-limited per IP) take one payload defined in `src/feedback.ts`, which also validates it and scrubs obvious PHI (emails, phones, SSNs, dates, long digit runs, tokens, URL query strings). The stdio tool and paubox-cli's `paubox feedback` scrub locally and POST to `/api/feedback` (`PAUBOX_FEEDBACK_URL` overrides); the hosted tool calls `submitFeedback` in `lib/feedback.ts` directly. Delivery is a Paubox secure email configured by `PAUBOX_FEEDBACK_API_KEY` / `_FROM` / `_TO`; without them the endpoint answers 503 rather than dropping feedback. Feedback text never goes to Sentry, Slack or logs — only its id, category, source and tool. Keep the payload in step with paubox-cli's `src/lib/feedback.ts`
- **MCP tools (stdio / npm package)**: `src/stdio.ts` — same tool set as the HTTP server; API key from the `PAUBOX_API_KEY` env var; no per-call credential params
- **Email auth**: the email tools authenticate with the API key alone, sent as `Authorization: Bearer <apiKey>` — no API username is required anywhere. (The legacy `Token token=<apiKey>` scheme is still accepted by the API, but Bearer is the documented preference.)
- **Email API client**: `lib/paubox-email.ts` — axios-based client for the Paubox Email API (`https://api.paubox.com/v1/email`); it replaced the `paubox-node` npm package. The `/email` path segment is required — the bare `/v1` prefix is unrouted and returns an HTML 404 from the gateway
- **API base URL**: `lib/paubox-api.ts` exports `PAUBOX_API_BASE_URL` (env, default `https://api.paubox.com`), and every hosted client builds its base from it. It is a base, not a host: pauboxlab serves the Email API at `https://api.stg.pauboxlab.com/emailapi/v1/email`, and forms, marketing and webhooks are not deployed there
- **Forms auth**: the forms management tools authenticate with a scoped Paubox API key carrying the `forms` scope, sent as `Authorization: Bearer <key>` — they reuse the existing `apiKey` credential. `get_form` and `submit_form` remain credential-free (though `get_form` uses the authenticated endpoint when an `apiKey` is available, so inactive/archived forms become retrievable)
- **Forms API client**: `lib/paubox-forms.ts` — typed client for the Paubox Forms API (`https://api.paubox.com/v1/forms`) used by `app/[transport]/route.ts`; `src/stdio.ts` inlines its own minimal fetch-based client because the stdio build cannot import from `lib/`. As with email, the `/v1` prefix is required — a bare `/forms` base is unrouted
- **Marketing client is now `/v1/email`**: Paubox Marketing is part of the Email API. `src/email-marketing.ts` (re-exported by `lib/email-marketing.ts`) holds a fetch-based client for the marketing resources under `https://api.paubox.com/v1/email` and `registerEmailMarketingTools`, so both builds register the same 97 tools, the way `registerProjectTools` works: hosted passes `EMAIL_API_BASE_URL` (from `PAUBOX_API_BASE_URL`) and `pauboxFetch('http', …)`, stdio its `EMAIL_API_BASE_URL` and `paubox`. Like `src/project-config.ts` it imports no sibling modules. Covers every operation in pb_email_api's `docs/marketing/openapi/contract/customer.yaml` except brands (not published at the public base URL) and the unsubscribe page logo upload (`PUT`/`DELETE /settings/unsubscribe_page/logo`, binary and not available yet). The contract's server is `/v2`, the service-host alias; pb_email_api serves the same routers under `/v1/email`. Same API key and Bearer header as the email tools; a key with `email_api` or `marketing` scope works. Conventions the client and tools encode:
  - Creates and updates return `{object, id}`, deletes `{object, id, deleted: true}`, lists `{object: "list", has_more, data}`. Tools return the body as JSON. Every list tool takes `limit` (1-100), `after` and `before`; passing both cursors is refused locally
  - Errors are `{statusCode, name, message}`. `PauboxEmailMarketingError` keeps `status` and `name` (as `code`), and the message reads `Paubox Email API error (HTTP 409, conflict): …`. The Email API's `{errors: [...]}` envelope is read too, since templates and suppressions answer through its auth layer
  - UUID path ids are checked locally; ids that may be an email, alias or name (contacts, templates, events, suppressions, form ids) are percent-encoded and `.`/`..` refused, so caller text can't retarget the request
  - Query lists (`status`, `metrics`, `dimensions`, `segment_id`, `broadcast_id`, …) are sent comma-separated
  - `send_broadcast` requires `expected_recipients_count`: the flow is draft → `get_broadcast_audience` → approval → send, and the API refuses (409) an audience more than 5% larger than approved. This is the approach of PR #109, without its HMAC confirmation token
  - `create_contact_import` takes `csv` text for a one-call multipart import (the presigned upload URL is useless to a client that can't PUT a file), or `file_name`/`content_type`/`size_bytes` for the presigned flow
- **Legacy marketing (deprecated)**: the fifteen tools below still call `/v1/marketing`, which retires 2027-01-31. Each description starts with `Deprecated:` and names its replacement; keep it that way until they are removed. The forms tools' `subscriptionListId` is the legacy list and points to `link_form_to_segment`
- **Marketing auth**: the marketing tools reuse the same `apiKey` as the email tools — no extra scope or credential. They call the *username-less* Marketing API gateway, whose `ApplicationController#token_authenticate_keyless` resolves the customer by asking the Email API's `/v1/paubox_marketing/auth_check` who the Bearer token belongs to, then loads the `PauboxMarketingCustomer` by the returned `endpoint_username`. A valid key with no marketing customer yields a 404 `Customer Not Found`, which the client maps to "No legacy Marketing account is associated with this API key" plus the retirement date and the replacement tools, rather than a generic not-found
- **Legacy Marketing API client**: `lib/paubox-marketing.ts` — typed client for the legacy Paubox Marketing API (`https://api.paubox.com/v1/marketing`) used by `app/[transport]/route.ts`; `src/stdio.ts` inlines its own fetch-based equivalent, same as forms. The `/v1` prefix is required here too. Notes that bit us and are encoded in the client:
  - Responses are `fast_jsonapi` documents (`{data: [{id, type, attributes}], total_count, page_info}`); `flattenDocument` collapses them to `{id, ...attributes}` so the model sees flat records
  - ID types are inconsistent upstream: subscribers, subscription lists, dynamic lists, and custom field types key on **uuid**; campaign mailings and campaign sends key on integer **id**. `subscriptionListId` was an integer until list ids turned out to be uuids (list_subscription_lists returns them and the API accepts them), which made every named-list call fail validation
  - `/lists`, `/subscription_lists`, and `/dynamic_lists` ignore `page`/`items` unless `use_pagination` is also set
  - `SubscriberSerializer` gates statistics on the literal string `"true"`, not a boolean
  - `EmailMarketingAnalyticsController#index` derives the report from the **last path segment**, and `request_types.fetch` raises on an unknown key (an opaque 500) — hence the closed `ANALYTICS_REPORTS` enum. Bare `/analytics` is not a valid report
  - Bulk operations return a job id (`jid`/`bid`) rather than a result; poll with `get_marketing_bulk_job`
- **Legacy marketing scope (deliberate)**: the legacy tools stay read-only plus safe subscriber/list writes. Legacy campaign sending, scheduling, and bulk deletion are *not* exposed; sending goes through the Email API's broadcasts (`send_broadcast`). `__tests__/mcp-server.test.ts` asserts the legacy names stay absent
- **Sending-domain tools**: `list_sending_domains`, `add_sending_domain`, `get_sending_domain`, `verify_sending_domain`, `delete_sending_domain` call the Email API's `/v1/email/domains` with the same `apiKey`. Hosted client: `lib/paubox-domains.ts`; stdio inlines `domainsRequest`. Descriptions live once in `src/domain-tools.ts` (re-exported by `lib/domain-tools.ts`) so both builds tell the model the same workflow. Adding and removing need a full-access key; the API's 403 sentence is passed through as is. Errors read the v1 envelope's `details` rather than `title`, because `title` is only "Forbidden" or "Conflict"
- **paubox.toml tools**: `pull_project_config`, `plan_project_config`, `apply_project_config`, in `src/project-config.ts` (re-exported by `lib/project-config.ts`), which holds the parser, the API calls, the planner and `registerProjectTools`, so both builds register identical tools; each build passes only its key, base URL, `pauboxFetch` transport and env (stdio: `process.env`; hosted: none, so an `env(VAR)` mailbox password is a plan error). It mirrors paubox-cli's `src/lib/project/`: keep the file format and planning rules in step so a file pulled by one pushes from the other. The tools exchange a `files` map (path → content) rather than touching disk. `apply_project_config` recomputes the plan and refuses unless its `plan_id` matches; the id hashes the plan, the files and the account state, because a plan line like "body: changed" reads the same whatever the dashboard now says. Templates are keyed by `id`, not name (staging has three named `secure_message_template`): pull writes ids, `templateBodies` is indexed by position, and an id-less entry adopts a remote template by name only when exactly one matches. Listing forms infers the customer from the key but needs the `forms` scope or full access; a 401/403 skips the section. Receiving domains with `capabilities.receiving === false` are filtered out. smol-toml is loaded with a lazy `import()`: its types are ESM-only, stdio compiles to CommonJS, and jest runs ESM, and `import()` is the one form all three accept
- **OAuth endpoints**: `app/oauth/authorize/route.ts` and `app/oauth/token/route.ts` — implement OAuth 2.1 + PKCE so connecting the connector opens Sign in with Paubox
- **Sign in with Paubox**: `lib/paubox-sign-in.ts` and `app/oauth/callback/route.ts`. When `PAUBOX_SIGN_IN_APPROVAL_URL` and `PAUBOX_IAM_URL` are both set, `GET /oauth/authorize` validates the request and sends the browser straight to the approval page on next.paubox.com (no page of ours in between), and POST refuses a pasted key (`sign_in_required`); the paste-a-key form appears only where sign-in isn't configured (local development, legacy staging). The redirect carries our own PKCE challenge and state, and seals the flow into the `__Host-paubox-mcp-sign-in` cookie (JWE, 10 min). next.paubox.com returns to `/oauth/callback`, which redeems IAM's one-time code at `/v2/api_key_grants/redeem` and issues an ordinary auth code for the new key. It 302s to an http(s) or loopback callback; an app-link callback (`claude://`) gets a 200 page instead (`lib/client-redirect.ts`) that opens the app by script and by link, because a 302 to an app link leaves the tab on the approval page. The page's CSP allows only its nonce. IAM accepts the redeem from any caller in its AWS account (no role check yet; PKCE protects the code): the `x-aws-auth` header is a presigned STS GetCallerIdentity URL in us-west-2. The client named on the approval page comes from the allowlisted callback, never from `/register`
- **Key checks (ADR-054 §6)**: `lib/iam-keys.ts`. Both `/oauth/token` grants ask IAM's `GET /v1/api_key_entitlements` about the key: a 401 answers `invalid_grant` so the client signs in again; any other failure, a timeout (5 s), a redirect or no `PAUBOX_IAM_URL` is temporary, never `invalid_grant`: the new tokens keep the scopes the refresh token carried, so the tool list holds steady through an IAM blip. `/oauth/callback` asks too, right after the redeem (IAM's redeem response has no scopes), and seals the answer into the auth code, or `[]` if IAM can't say, so a first token never lists more than was approved; a pasted key's code carries none. 5xx and no-response IAM failures go to Sentry (`reportIamFailure`, tags `iam_route` and `request_id`, never the key); 4xx doesn't. `instrumentation.ts` refuses to start with only one of `PAUBOX_SIGN_IN_APPROVAL_URL` and `PAUBOX_IAM_URL`, which would bring back the key form and turn off key checks. The scopes ride in both of our sealed tokens (`scopes`), so `tools/list` costs no IAM call. `/oauth/revoke` (RFC 7009, `revocation_endpoint`) unseals either of our tokens, expired or not, and calls IAM's `DELETE /v2/authorized_apps/current` with the key as Bearer; it answers 200 for a token that isn't ours or an IAM 2xx, 401 or 404, and 503 with `Retry-After` for anything else, so the client retries. IAM's route must be live before this deploys: today's IAM 404s it, which reads as done. IAM calls refuse redirects (`redirect: 'error'`), since fetch drops the Bearer header on a cross-origin hop and IAM would answer 401
- **Tools follow the scopes**: `lib/tool-scopes.ts` maps every hosted tool to the key scopes any one of which can use it, strictly by approved scope (deliberately, though pb_email_api and paubox_marketing accept either key): email, domain, receiving and paubox.toml tools take `email_api`, legacy marketing tools `marketing`, the Email API marketing tools `email_api` or `marketing` (pb_email_api's `/v1/email` marketing routes accept either, and a connection approved only for Marketing must keep its marketing tools now that Marketing lives in the Email API), forms management `forms`, webhooks `email_api` or `forms`, adding or deleting a sending domain `full_access`, and `get_form`, `submit_form`, `submit_feedback` none. `limitToolsToScopes` disables the rest, so `tools/list` omits them and a call is refused. No scopes known (the `x-paubox-api-key` header, a pasted key, a token from before scopes), or `full_access` (whose product scopes IAM omits when its product lookup fails), lists everything, which is how the `tools.json` parity test still sees the full set. A new tool needs a `TOOL_SCOPES` entry or registration throws
- **Discovery**: `app/.well-known/oauth-authorization-server/route.ts` and `app/.well-known/oauth-protected-resource/route.ts`
- **JWT helpers**: `lib/oauth-jwt.ts` — sign/verify auth codes and access tokens using `jose`
- **Client identification (ADR-050)**: `src/client-identity.ts` (shared by both builds; the hosted server reaches it through `lib/client-identity.ts`) adds `User-Agent: paubox-mcp/<v> (node/<v>; <os> <arch>; http|stdio)`, `X-Paubox-Client`, `X-Paubox-Client-Version`, `X-Paubox-Client-Command` (the tool name) and a fresh `X-Request-Id: pbmcp-<uuid>` to every request bound for a Paubox host. Hosted: an interceptor on the global axios instance, installed in `app/[transport]/route.ts`. stdio: every API call goes through `paubox(...)` (`pauboxFetch`), so don't call `fetch` directly there. `instrumentToolRegistration(server)` runs each tool in a context. When a tool call ends on a failed Paubox request, it appends `Paubox request ID: pbmcp-…` to the result text. The hosted server also reports 5xx, no-response and thrown failures to Sentry, tagged `mcp_tool` and `request_id`; 4xx failures are not reported. Never put tool arguments in these headers (HIPAA). Find a request in Graylog with `request_id:"pbmcp-…"`, or all MCP traffic with `paubox_client:paubox-mcp`. Tests set `PAUBOX_SENTRY_DISABLED=true` (jest.setup.js) so simulated failures stay out of the production Sentry project
- **Credential resolution priority** (highest first): `x-paubox-api-key` header → `Authorization: Bearer <token>`. Tools take no `apiKey` parameter, so a key never passes through the model's context; an `apiKey` argument sent by an old client is stripped by the schema and ignored. Only the API key is needed; a legacy `x-paubox-api-user` header or an old OAuth token carrying `apiUser` is tolerated and ignored

## Building the stdio package

```bash
pnpm build:stdio   # compiles src/stdio.ts → dist/stdio.js
```

The compiled binary is what `npx @paubox/mcp@latest` runs. Test it locally:

```bash
PAUBOX_API_KEY=xxx node dist/stdio.js
```

`package.json`'s `files` must stay `["dist"]`, not `["dist/stdio.js"]`. `src/stdio.ts` imports sibling modules (e.g. `./validate-form-id.js`), which `tsc` emits alongside `dist/stdio.js`; narrowing `files` to the single entry point publishes a package that dies at startup with `Cannot find module './validate-form-id.js'`. Verify with:

```bash
npm pack --dry-run   # dist/stdio.js AND its siblings must be listed
```
