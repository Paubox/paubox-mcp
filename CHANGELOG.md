# Changelog

All notable changes to this project will be documented in this file.

This changelog tracks the **`@paubox/mcp` npm package** — the stdio server that
AI clients spawn locally. The hosted server at `https://mcp.paubox.com/mcp` is
deployed independently from `main` and is not versioned here.

## [2.14.1](https://github.com/Paubox/paubox-mcp/compare/v2.14.0...v2.14.1) (2027-01-02)


### Bug Fixes

* **forms:** give fields with the same label different field names ([#154](https://github.com/Paubox/paubox-mcp/issues/154)) ([db0e610](https://github.com/Paubox/paubox-mcp/commit/db0e61010d769eb5be4d14f97f3f868247af627c))

## [2.14.0](https://github.com/Paubox/paubox-mcp/compare/v2.13.0...v2.14.0) (2027-01-01)


### Features

* **forms:** submit to forms that require hCaptcha with the API key ([#152](https://github.com/Paubox/paubox-mcp/issues/152)) ([3190ecc](https://github.com/Paubox/paubox-mcp/commit/3190eccc4f5a1913c474cfa753c8ade331b06469))

## [2.13.0](https://github.com/Paubox/paubox-mcp/compare/v2.12.0...v2.13.0) (2026-12-31)


### Features

* **forms:** get_form_analytics, and completion rate in get_form_stats ([#150](https://github.com/Paubox/paubox-mcp/issues/150)) ([7df7be3](https://github.com/Paubox/paubox-mcp/commit/7df7be3a6c2ac308f8ac3b35d8df3698f39d841e))

## [2.12.0](https://github.com/Paubox/paubox-mcp/compare/v2.11.0...v2.12.0) (2026-12-30)


### Features

* **forms:** tell agents about choice_font_size ([#149](https://github.com/Paubox/paubox-mcp/issues/149)) ([c2bc192](https://github.com/Paubox/paubox-mcp/commit/c2bc19231ccf71ca4d09779678888566e3009e3a))
* **oauth:** hold an OAuth connection in place of an API key ([#144](https://github.com/Paubox/paubox-mcp/issues/144)) ([f64cd40](https://github.com/Paubox/paubox-mcp/commit/f64cd40a20a9547aed978008688c1f3bbb684713))
* **oauth:** turn on OAuth connections in production ([#148](https://github.com/Paubox/paubox-mcp/issues/148)) ([af35089](https://github.com/Paubox/paubox-mcp/commit/af35089aba15f27b93652d90716ec167afc6dd2a))

## [2.11.0](https://github.com/Paubox/paubox-mcp/compare/v2.10.1...v2.11.0) (2026-12-22)


### Features

* **oauth:** accept Gemini Enterprise's connector callback ([#145](https://github.com/Paubox/paubox-mcp/issues/145)) ([b278676](https://github.com/Paubox/paubox-mcp/commit/b2786768a3e82533f4a5bc9e525107c1a51cb708))

## [2.10.1](https://github.com/Paubox/paubox-mcp/compare/v2.10.0...v2.10.1) (2026-12-22)


### Bug Fixes

* **oauth:** accept every Perplexity connector callback ([#142](https://github.com/Paubox/paubox-mcp/issues/142)) ([cdbe63a](https://github.com/Paubox/paubox-mcp/commit/cdbe63a76626019cbb1ccf33bf4eec940b76ae35))

## [2.10.0](https://github.com/Paubox/paubox-mcp/compare/v2.9.0...v2.10.0) (2026-12-22)


### Features

* list every Marketing tool for an Email API key ([#138](https://github.com/Paubox/paubox-mcp/issues/138)) ([a81de42](https://github.com/Paubox/paubox-mcp/commit/a81de42085ed8cf6ea207e7e6c45efaff5fac0dc))
* url-form attachments on send_secure_email / schedule_email ([#140](https://github.com/Paubox/paubox-mcp/issues/140)) ([a034f8c](https://github.com/Paubox/paubox-mcp/commit/a034f8c7d06862e64dd60588d9e103011693b8c6))
* **vercel:** add Vercel connectable-account integration ([#139](https://github.com/Paubox/paubox-mcp/issues/139)) ([75b5853](https://github.com/Paubox/paubox-mcp/commit/75b585379462c781837068daa8144581376093cb))


### Bug Fixes

* **annotations:** flag contact creates and imports for OpenAI scan ([#141](https://github.com/Paubox/paubox-mcp/issues/141)) ([a65c3e1](https://github.com/Paubox/paubox-mcp/commit/a65c3e132eac1ed14a451784d985d6836e9ca4fd))
* leave request IDs out of ChatGPT tool errors ([#133](https://github.com/Paubox/paubox-mcp/issues/133)) ([fbf7276](https://github.com/Paubox/paubox-mcp/commit/fbf727630ded7d0d800c30bf60b70fa8d8984a51))
* **receiving:** drop the mailbox password from every tool ([#131](https://github.com/Paubox/paubox-mcp/issues/131)) ([6fefca6](https://github.com/Paubox/paubox-mcp/commit/6fefca6c770dd060262924d9493818df91723ab9))

## [2.9.0](https://github.com/Paubox/paubox-mcp/compare/v2.6.1...v2.9.0) (2026-12-16)


### Features

* Email API marketing tools on /v1/email (contacts, segments, broadcasts, automations and more) ([#124](https://github.com/Paubox/paubox-mcp/issues/124)) ([701aea7](https://github.com/Paubox/paubox-mcp/commit/701aea71a8689eb11ae9bb186bb1e53d8acf5bd1))
* **oauth:** accept Perplexity's connector callbacks ([#125](https://github.com/Paubox/paubox-mcp/issues/125)) ([f5ada6c](https://github.com/Paubox/paubox-mcp/commit/f5ada6c29263b92a75d94a6a8d80e720f9074d21))
* **oauth:** authorized apps: sign-in only, key checks, revoke, scopes ([#121](https://github.com/Paubox/paubox-mcp/issues/121)) ([d0f005e](https://github.com/Paubox/paubox-mcp/commit/d0f005e04a89f8bd33b3fa384ad5d523c7891017))
* **well-known:** serve Muse connector-submission challenge ([#128](https://github.com/Paubox/paubox-mcp/issues/128)) ([d72b176](https://github.com/Paubox/paubox-mcp/commit/d72b176bebba0f74cebfe5edea998904841da1f3))
* **well-known:** serve OpenAI apps domain-verification challenge ([#126](https://github.com/Paubox/paubox-mcp/issues/126)) ([cd6352c](https://github.com/Paubox/paubox-mcp/commit/cd6352c5b05c339390e0ba73985647f57c03ef15))


### Bug Fixes

* **annotations:** mark create_form and update_form as open world ([#129](https://github.com/Paubox/paubox-mcp/issues/129)) ([e3b1953](https://github.com/Paubox/paubox-mcp/commit/e3b1953e1ec1bf3ef3eb90768a45988390d44c74))
* **oauth:** accept ChatGPT's per-connector callback ([#127](https://github.com/Paubox/paubox-mcp/issues/127)) ([dfa39b8](https://github.com/Paubox/paubox-mcp/commit/dfa39b85d20aea5b9da9a117fcf4ffc492f2d132))
* **sentry:** scrub credentials, tokens and cookies from events ([#122](https://github.com/Paubox/paubox-mcp/issues/122)) ([dd18583](https://github.com/Paubox/paubox-mcp/commit/dd18583226b237cd7718957adfa936d60eb58b4b))


### Miscellaneous Chores

* release 2.9.0 ([#130](https://github.com/Paubox/paubox-mcp/issues/130)) ([26b6822](https://github.com/Paubox/paubox-mcp/commit/26b6822fd55d07a8b044ae9cd51d5cd795a2f625))

## [2.6.1](https://github.com/Paubox/paubox-mcp/compare/v2.6.0...v2.6.1) (2026-12-10)


### Bug Fixes

* accept subscription list UUIDs in subscriber tools ([#113](https://github.com/Paubox/paubox-mcp/issues/113)) ([2f2141f](https://github.com/Paubox/paubox-mcp/commit/2f2141ff13979b09d1568299e73210fbf5a41470))
* fill form builder defaults in create_form and update_form ([#114](https://github.com/Paubox/paubox-mcp/issues/114)) ([f681d54](https://github.com/Paubox/paubox-mcp/commit/f681d5411b7b55e37aca597a0bfe418831f0e4a3))

## [2.6.0](https://github.com/Paubox/paubox-mcp/compare/v2.5.0...v2.6.0) (2026-12-10)


### Features

* paubox.toml tools (pull, plan, apply project config) ([#111](https://github.com/Paubox/paubox-mcp/issues/111)) ([363076d](https://github.com/Paubox/paubox-mcp/commit/363076d8b6fd023c1b8511fbd0f68570169e667b))

## [2.5.0](https://github.com/Paubox/paubox-mcp/compare/v2.4.0...v2.5.0) (2026-12-10)


### Features

* add submit_feedback tool and /api/feedback endpoint ([#96](https://github.com/Paubox/paubox-mcp/issues/96)) ([5e24d16](https://github.com/Paubox/paubox-mcp/commit/5e24d16116128018d3d31e740950ac82a55ef743))

## [2.4.0](https://github.com/Paubox/paubox-mcp/compare/v2.3.0...v2.4.0) (2026-12-10)


### Features

* add idempotencyKey and externalId to send_secure_email ([#95](https://github.com/Paubox/paubox-mcp/issues/95)) ([a994388](https://github.com/Paubox/paubox-mcp/commit/a994388bb6c79e1c0367e9fd2323cbb1b343e551))

## [2.3.0](https://github.com/Paubox/paubox-mcp/compare/v2.1.2...v2.3.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* remove the apiKey tool parameter from the hosted MCP server ([#97](https://github.com/Paubox/paubox-mcp/issues/97))

### Features

* **oauth:** add Sign in with Paubox and more MCP client callbacks ([#100](https://github.com/Paubox/paubox-mcp/issues/100)) ([ad0747d](https://github.com/Paubox/paubox-mcp/commit/ad0747d372911f5f8cd2ce9abba0f95aa2a598bb))
* remove the apiKey tool parameter from the hosted MCP server ([#97](https://github.com/Paubox/paubox-mcp/issues/97)) ([983898e](https://github.com/Paubox/paubox-mcp/commit/983898eaba910a267df7f00521738ea96aae3ec4))
* sending domain tools for adding, verifying and removing the domains an account sends from ([#103](https://github.com/Paubox/paubox-mcp/issues/103)) ([68be703](https://github.com/Paubox/paubox-mcp/commit/68be70307790afb2c839dffb7e2df5e352f381ee))
* turn on Sign in with Paubox in production ([#104](https://github.com/Paubox/paubox-mcp/issues/104)) ([170cb97](https://github.com/Paubox/paubox-mcp/commit/170cb9799d90f2d31f9c1dd043c25e67bcc27f86))


### Bug Fixes

* drop the always-undefined Message ID from send results ([#105](https://github.com/Paubox/paubox-mcp/issues/105)) ([8b45e80](https://github.com/Paubox/paubox-mcp/commit/8b45e80f53ad331d29b9126d8517cea575cae66a))


### Miscellaneous Chores

* release 2.3.0 ([#107](https://github.com/Paubox/paubox-mcp/issues/107)) ([ddc9db4](https://github.com/Paubox/paubox-mcp/commit/ddc9db49fb50de32ad1e5dc24ab22861508983b3))

## [2.1.2](https://github.com/Paubox/paubox-mcp/compare/v2.1.1...v2.1.2) (2026-12-02)


### Bug Fixes

* leave out empty cc and bcc instead of sending null ([#92](https://github.com/Paubox/paubox-mcp/issues/92)) ([87eb544](https://github.com/Paubox/paubox-mcp/commit/87eb5441fb759b424ebcb3c2aecb609277f8dd9c))


### Miscellaneous Chores

* release 2.1.2 ([#93](https://github.com/Paubox/paubox-mcp/issues/93)) ([e76fe38](https://github.com/Paubox/paubox-mcp/commit/e76fe384457c561d28c5a85dbe23135891781b1a))

## [2.1.1](https://github.com/Paubox/paubox-mcp/compare/v2.1.0...v2.1.1) (2026-12-01)


### Bug Fixes

* default list_forms to the API key's customer ([#89](https://github.com/Paubox/paubox-mcp/issues/89)) ([17c055f](https://github.com/Paubox/paubox-mcp/commit/17c055f61a462b2086da22d90fdc093571ee889b))
* leave out empty cc and bcc instead of sending null ([#92](https://github.com/Paubox/paubox-mcp/issues/92)) ([87eb544](https://github.com/Paubox/paubox-mcp/commit/87eb5441fb759b424ebcb3c2aecb609277f8dd9c))

## [2.1.0](https://github.com/Paubox/paubox-mcp/compare/v2.0.1...v2.1.0) (2026-11-20)


### Features

* identify paubox-mcp to Paubox APIs and surface request ids (ADR-050) ([#88](https://github.com/Paubox/paubox-mcp/issues/88)) ([6c4a67e](https://github.com/Paubox/paubox-mcp/commit/6c4a67e1b0c0c6f171706ee225041c20b8822101))


### Bug Fixes

* advertise the public origin in the 401 WWW-Authenticate header ([#86](https://github.com/Paubox/paubox-mcp/issues/86)) ([f9f9e96](https://github.com/Paubox/paubox-mcp/commit/f9f9e9637a695d66749b82b878e395d2e1960d7e))

## [2.0.1](https://github.com/Paubox/paubox-mcp/compare/v2.0.0...v2.0.1) (2026-10-24)


### Bug Fixes

* **docker:** pin node 22.23.4 (CVE-2026-111497) ([#84](https://github.com/Paubox/paubox-mcp/issues/84)) ([043d672](https://github.com/Paubox/paubox-mcp/commit/043d672c60b755b7bb15bc6408c1c2d120ce91ca))

## [2.0.0](https://github.com/Paubox/paubox-mcp/compare/v1.2.1...v2.0.0) (2026-10-14)


### ⚠ BREAKING CHANGES

* point the webhook tools at the pb_webhooks service ([#82](https://github.com/Paubox/paubox-mcp/issues/82))

### Bug Fixes

* point the webhook tools at the pb_webhooks service ([#82](https://github.com/Paubox/paubox-mcp/issues/82)) ([621d932](https://github.com/Paubox/paubox-mcp/commit/621d93262407f92a4eca28c61aac92b1df19251a))

## [1.2.1](https://github.com/Paubox/paubox-mcp/compare/v1.2.0...v1.2.1) (2026-10-02)


### Bug Fixes

* **receiving:** identify received emails and attachments by Paubox UUID ([#80](https://github.com/Paubox/paubox-mcp/issues/80)) ([04a91cc](https://github.com/Paubox/paubox-mcp/commit/04a91cc1ccb6cf32c7bf5c655106e4f47c810a91))

## [1.2.0](https://github.com/Paubox/paubox-mcp/compare/v1.1.0...v1.2.0) (2026-09-17)


### Features

* webhook endpoint management tools ([#75](https://github.com/Paubox/paubox-mcp/issues/75)) ([960083d](https://github.com/Paubox/paubox-mcp/commit/960083d5176cacbedf7147b0b758aee25c883962))

## [1.1.0](https://github.com/Paubox/paubox-mcp/compare/v1.0.3...v1.1.0) (2026-09-16)


### Features

* add receiving (inbound email) tools ([#73](https://github.com/Paubox/paubox-mcp/issues/73)) ([4454cab](https://github.com/Paubox/paubox-mcp/commit/4454cab5c96890d42dcfc4c0d72e4e219402843e))

## [1.0.3](https://github.com/Paubox/paubox-mcp/compare/v1.0.2...v1.0.3) (2026-09-11)


### Bug Fixes

* allow Node 24 and report the real version to MCP clients ([#70](https://github.com/Paubox/paubox-mcp/issues/70)) ([fb70560](https://github.com/Paubox/paubox-mcp/commit/fb70560c8726a5ada8bed628f72badc84408d1e5))

## [1.0.2](https://github.com/Paubox/paubox-mcp/compare/v1.0.1...v1.0.2) (2026-09-10)


### Bug Fixes

* declare repository metadata so provenance can be verified ([#68](https://github.com/Paubox/paubox-mcp/issues/68)) ([2246a63](https://github.com/Paubox/paubox-mcp/commit/2246a6315823ed31cc6844257aa661a719de39e9))

## [1.0.1](https://github.com/Paubox/paubox-mcp/compare/v1.0.0...v1.0.1) (2026-09-10)

**No functional changes.** The package contents are identical to `1.0.0`.

This release exists to exercise the automated publish path. `1.0.0` was
published by hand, because npm cannot configure a trusted publisher for a
package that does not yet exist — so this is the first release to go out over
OIDC, and the first to prove the pipeline works end to end.

### Release tooling

- Publish job runs on Node 22 with npm upgraded in place, rather than Node 24. `engines.node` is `22.x` and pnpm enforces it, so Node 24 failed at install before reaching the publish step ([#66](https://github.com/Paubox/paubox-mcp/issues/66))

## 1.0.0 (2026-09-10)

First tagged release, and the first version for which the `npx @paubox/mcp@latest`
instructions in the README resolve — the package had never been published.

The hosted server at `https://mcp.paubox.com/mcp` has been running throughout;
this version number describes the npm package only.

**Tools exposed**, over both transports:

- **Email** — `send_secure_email`, `check_email_status`, `schedule_email`, `get_scheduled_email`, `reschedule_email`, `cancel_scheduled_email`
- **Forms** — `get_form`, `submit_form`, `list_forms`, `create_form`, `update_form`, `copy_form`, `archive_form`, `unarchive_form`, `get_form_stats`, `list_form_submissions`, `export_submissions_csv`, `export_submission_pdf`
- **Marketing** — `list_marketing_lists`, `list_dynamic_lists`, `list_subscription_lists`, `create_subscription_list`, `get_subscribed_count`, `list_subscribers`, `get_subscriber`, `create_subscriber`, `update_subscriber`, `list_subscriber_custom_fields`, `get_campaign_analytics`, `list_campaign_sends`, `list_campaign_deliveries`, `get_marketing_bulk_job`
- **Access** — `validate_credentials`, `validate_marketing_access`

**Authentication differs by transport.** The npm package reads `PAUBOX_API_KEY`
from the environment at spawn time; the hosted server resolves the key from an
OAuth token, the `x-paubox-api-key` header, or a tool parameter.

### Features

* add RFC 7591 dynamic client registration endpoint ([#31](https://github.com/Paubox/paubox-mcp/issues/31)) ([8594a86](https://github.com/Paubox/paubox-mcp/commit/8594a86b8ecb274c208e82247c28ed0aa77b2b25))
* add scheduled send support ([#60](https://github.com/Paubox/paubox-mcp/issues/60)) ([9d431ad](https://github.com/Paubox/paubox-mcp/commit/9d431ad36fc02980b7de25720dab1324e19f1ad6))
* add Sentry error monitoring and performance tracking ([f911e33](https://github.com/Paubox/paubox-mcp/commit/f911e33315247c9cd57bb11b7540c1c805317929))
* attachments on send_secure_email / schedule_email; render message as real HTML ([#61](https://github.com/Paubox/paubox-mcp/issues/61)) ([2904c95](https://github.com/Paubox/paubox-mcp/commit/2904c9561c568cabe764828eba7c570b42c3dc31))
* optional `html` body on send_secure_email / schedule_email ([#62](https://github.com/Paubox/paubox-mcp/issues/62)) ([4db93e7](https://github.com/Paubox/paubox-mcp/commit/4db93e71474573038610a1fcc0f51ebb19335891))


### Bug Fixes

* add .npmrc to disable pnpm minimumReleaseAge supply-chain check ([1dfad63](https://github.com/Paubox/paubox-mcp/commit/1dfad632e6ebb69da0b807c10154ce27f9c7e711))
* add vercel.json to use pnpm 9 and skip frozen-lockfile ([b6b7634](https://github.com/Paubox/paubox-mcp/commit/b6b7634538a4e66484e6abde4ccdeed83267bf66))
* correct OAuth form credential descriptions and remove wrong placeholder ([40767fd](https://github.com/Paubox/paubox-mcp/commit/40767fdb4d7212ca99cbc11a816d78bcac361728))
* enforce the Node 22 requirement instead of warning about it ([f3c4706](https://github.com/Paubox/paubox-mcp/commit/f3c47066da6564d06c11d0942f255ad034099f1f))
* guard the MCP tool list against doc drift and document the marketing tools ([4f8eed3](https://github.com/Paubox/paubox-mcp/commit/4f8eed3aeafd8e4ecf3a8df1c35c351f63169c9f))
* guard the MCP tool list against doc drift and document the marketing tools ([615a741](https://github.com/Paubox/paubox-mcp/commit/615a7412a14595228fab52ff8b7b4356f6fad86b))
* let the OS pick test server ports instead of hard coding them ([763c8ee](https://github.com/Paubox/paubox-mcp/commit/763c8eea48a11eb845303d311d3e3b45974c6ab9))
* normalize formJson so string input is stored as an object ([3b29881](https://github.com/Paubox/paubox-mcp/commit/3b298815bd4c2f4ac0557e6c4a9274896d9e9ede))
* normalize req.url to /mcp before passing to mcp-handler ([a16fd44](https://github.com/Paubox/paubox-mcp/commit/a16fd44d7b6dbada17c795e146710e93203b5e9a))
* normalize req.url to /mcp before passing to mcp-handler ([8d1123c](https://github.com/Paubox/paubox-mcp/commit/8d1123c9571f0f39e1fad64324dcdbe361e68077))
* pin pnpm to v9 in CI to avoid minimumReleaseAge policy on browserify-sign ([9249f28](https://github.com/Paubox/paubox-mcp/commit/9249f28c02a44a02cf3c4b9d561e26ad3f0fdd46))
* require transport-level auth, return 401 + WWW-Authenticate when unauthenticated ([40c9691](https://github.com/Paubox/paubox-mcp/commit/40c9691362b90045431dc6626e23698f493c48da))
* resolve internal AWS IP in OAuth discovery metadata ([6d4d2f0](https://github.com/Paubox/paubox-mcp/commit/6d4d2f0a811ca83ecaea68ffe0e3e46ca51359fb))
* resolve internal AWS IP in OAuth discovery metadata ([0e309d5](https://github.com/Paubox/paubox-mcp/commit/0e309d56be3faa40843e5fdbc1c5f1716163996b))
* return 401 when unauthenticated so Claude.ai triggers OAuth ([abbc0b6](https://github.com/Paubox/paubox-mcp/commit/abbc0b6eace01a8edbcd6889a18f2f47ccdcf73e))
* rewrite POST / to /mcp for Claude.ai connector ([7905887](https://github.com/Paubox/paubox-mcp/commit/7905887c7f0b1fdc8684a6622d5b579c3f7982e0))
* rewrite POST / to /mcp for Claude.ai connector compatibility ([58187af](https://github.com/Paubox/paubox-mcp/commit/58187afe1c104c3fb7a5465041f67b4cd22d09e6))
* run jest --runInBand to fix CI timeout failures ([dee0af3](https://github.com/Paubox/paubox-mcp/commit/dee0af3ea8f352389bccfeab1f421c026e0687d0))
* run jest --runInBand to prevent parallel server startup timeouts in CI ([a0b5f00](https://github.com/Paubox/paubox-mcp/commit/a0b5f00c32605c0374bedc425e49db657b8feb21))
* serialize deploys and bound the stability wait ([#57](https://github.com/Paubox/paubox-mcp/issues/57)) ([9d882e4](https://github.com/Paubox/paubox-mcp/commit/9d882e46f53e19e1a3ea3fe138bd94aef5e87d64))
* set minimumReleaseAge policy to 0 in pnpm-workspace.yaml ([20799d5](https://github.com/Paubox/paubox-mcp/commit/20799d5a09142511e8a7c6c89645e1b704477393))
* stateless JWE refresh tokens + disable SSE transport ([c3efb58](https://github.com/Paubox/paubox-mcp/commit/c3efb58fa6b5a081e602c0e9d01a433cdcfdc651))
* stateless JWE refresh tokens + disable SSE transport ([#33](https://github.com/Paubox/paubox-mcp/issues/33)) ([dff7fe6](https://github.com/Paubox/paubox-mcp/commit/dff7fe61ad7af8bd9fecd107a35d368698d83d15))
* switch to pnpm install --no-frozen-lockfile in CI ([746a0c1](https://github.com/Paubox/paubox-mcp/commit/746a0c1b5953ecfa460be93413b11873ddfcdd00))
* update API username example from paubox_api to api_user ([ba48216](https://github.com/Paubox/paubox-mcp/commit/ba4821699c549e5e3a58d45937d3769c911f44ee))
* update API username example from paubox_api to api_user ([6f475b7](https://github.com/Paubox/paubox-mcp/commit/6f475b7681ed78c9fdb517385369ac62b042a3e9))
* use --frozen-lockfile in CI to prevent pnpm auto-resolving new packages ([55ac832](https://github.com/Paubox/paubox-mcp/commit/55ac832b0d6d61f1995680cd5e7ed86f8f9b5d08))
* use pnpm 9 in CI with packages field in workspace file ([444c5c6](https://github.com/Paubox/paubox-mcp/commit/444c5c6d5e29c4e385f11af828c6559dccf33cd2))
* wait for ECS stability so a deploy job can actually fail ([#56](https://github.com/Paubox/paubox-mcp/issues/56)) ([b532081](https://github.com/Paubox/paubox-mcp/commit/b532081365a11b03632b6edfb60d989d6eedf0b2))
