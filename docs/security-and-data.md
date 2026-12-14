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
- Read-only share links allow anonymous access to shared content, expire after 15 minutes, and can be revoked. Review content before sharing.
- Session and tool content is **not end-to-end encrypted**. The configured Relay
  can read and persist normalized content required for routing, replay,
  notifications, and account features.
- If `MIMO_API_KEY` is configured on the Relay, the text needed to generate a
  session title is sent to Xiaomi MiMo first with thinking disabled. A MiMo
  timeout falls back to DeepSeek when `DEEPSEEK_API_KEY` is configured; without
  either key, title generation is skipped.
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
