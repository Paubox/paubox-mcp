// Descriptions for the sending-domain tools, shared by the hosted server and
// the stdio package so the model sees the same guidance from both.

export const DOMAIN_TOOL_DESCRIPTIONS = {
  list_sending_domains:
    "List the domains this Paubox account sends email from, with each domain's status: not_started (never verified), pending (verification running), verified, or failed. An API key limited to one domain only sees that domain.",
  add_sending_domain:
    "Add a domain to send email from and get the DNS records to publish: a DKIM TXT record (Paubox generates the key; it also proves ownership), an SPF TXT record (merged with any existing SPF), and a recommended DMARC record. Adding a domain that's already on the account returns it again with created=false. Needs a full-access API key. After the records are published at the DNS provider, call verify_sending_domain.",
  get_sending_domain:
    "Get one sending domain by ID with the status of each DNS record. A record that failed its last check has a failure_reason (record_not_found, value_mismatch, spf_missing_include, multiple_spf_records) and observed, the values Paubox found in DNS, so you can say exactly what to fix. A domain that's failed has failure_reason verification_timed_out or records_missing.",
  verify_sending_domain:
    "Ask Paubox to check a sending domain's DNS records. Returns at once with the domain pending; the check runs in the background within about a minute, so call get_sending_domain afterwards for the result. The first call starts a 72-hour window to find the records.",
  delete_sending_domain:
    "Remove a sending domain by ID. Paubox stops signing its mail at once and the account can no longer send from it. Needs a full-access API key. Domains that other Paubox products also use can't be removed this way.",
} as const
