# Security, data processing, and session retention

[Back to README](../README.md)

## Security and data boundary

PocketCtl keeps repositories and agent processes on the development host, but
that does **not** mean session content stays local.

### Cloud retention for personal sessions

- A personal session archives automatically after more than 5 days without qualifying activity. Its history remains readable under the original permissions for 2 full days from actual archiving. Purge follows expiry and protection checks.
- Personal sessions with or without a host must be archived before automatic deletion. Linked sessions are deleted together only after every member has been archived, more than 2 days have passed since the latest archive or subsequent qualifying activity, and protection checks pass.
- New qualifying activity restores an automatic archive. A manually archived session stays archived and receives another 2 days from that activity. Reading, pinning and reconnecting do not renew retention.

Maintenance starts daily at 03:00 Asia/Shanghai. Protections cover Team sessions, unresolved ownership or dependencies, and valid in-flight operations. The formal notice and activation record govern effective dates and transition deadlines for existing data. [Personal session lifecycle notice](https://www.pocketctl.me/session-lifecycle-notice-20261214-v5.txt)

### Transport and sharing

- Production transport uses HTTPS/WSS.
- Release builds of the iOS app use HTTPS and WSS. Only Debug builds allow HTTP and WS for staging. Credentials are stored in device-only Keychain items accessible while unlocked and bound to the Relay address. Sign in again after upgrading from an unbound session, changing environments or changing the active staging address.
- New read-only links default to the creator alone, 15 minutes and automatic masking. You can also choose one day or seven days. Anyone with a public link can read and forward it without signing in. Disabling masking requires confirmation. Check the selected turns and title because masking can miss sensitive details. Revocation cannot recall saved copies. Legacy public links retain their original 15-minute lifetime.
- APNs receives a generic alert, the event type and the session and request identifiers needed for navigation. The app requests details under the signed-in identity. Identifiers grant no access.
- Session and tool content is **not end-to-end encrypted**. The configured Relay
  can read and persist normalized content required for routing, replay,
  notifications, and account features.
- If external titles are enabled and `MIMO_API_KEY` is configured on the Relay, the text needed to generate a
  session title is sent to Xiaomi MiMo first with thinking disabled. A MiMo
  timeout falls back to DeepSeek when `DEEPSEEK_API_KEY` is configured; without
  either key, title generation is skipped.
- External titles are enabled by default when a provider key is configured. To disable external session and subagent titles, set `RELAY_EXTERNAL_TITLES=false` in the Relay environment and restart the affected processes. This does not change Memory or local Agent settings. When enabled, title inputs are bounded and common tokens, email addresses, phone numbers and local paths are masked. Disable external titles for sensitive deployments.
- If Memory is enabled, model-assisted knowledge extraction sends the relevant
  repository text to the configured server-side provider. Pre-turn context
  packs travel through the authenticated Relay like other session content;
  the daemon never persists or logs them.
- If Team collaboration is enabled, explicit shared events and frozen Context
  are stored by Relay and delivered to selected members' Agents. Native private
  session logs are not shared automatically; Team Memory accepts only exact,
  authorized published references.
- Managed Codex/OpenCode endpoints and local runtime credentials remain on the
  development host; clients communicate through the authenticated Relay.

Review the current [Privacy Policy](https://www.pocketctl.me/privacy.html) before
using the hosted service or connecting sensitive repositories.

## Persisted deduplication digests

Relay events, child-agent usage and Memory Context runs support new SHA-256-derived keys. Existing rows keep their stored key and ID. Writers check both formats for prior rows, and replay and cleanup tools recognize both formats.

Upgrade the relevant Relay and Memory services and maintenance tools first. After old writers have exited, pause writes briefly and set `POCKETCTL_PERSISTED_DIGEST_V2=true` on all writers before resuming. Docker Compose passes through the same setting. The default keeps legacy writes enabled during rollout. After activation, use versions that can read both formats for replay and maintenance. Activation requires neither a schema change nor a backfill.
