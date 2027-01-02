# PG 13.23 shared migration rehearsal

Local synthetic data only. Never supply an existing DSN, data directory or real account.
The scripts use a cached Debian postgres:13 image pinned by local image ID. They create
fresh short-lived passwords, a private tmpfs cluster and two temporary restore containers.
Use Node 22, Docker, openssl, lsof and bash. Keep the whole checkout for the reviewed
approval index SQL. Each application directory must have its own locked dependencies
and compiled dist from npm run build. Use separate archives for Relay edd0723a2,
Memory e0917c70a and the Relay candidate under test.

Run from a new private directory outside the checkout, with absolute paths.

```bash
set -eu
fixture="$CHECKOUT/relay/scripts/shared-pg13/fixture.sh"
base="${TMPDIR:-/tmp}"
if [ -n "${POCKETCTL_BUILD_ROOT:-}" ]; then base="$POCKETCTL_BUILD_ROOT/test"; fi
cd "$(mktemp -d "$base/pctl.XXXXXXXX")"
trap 'if test -f fixture.keys; then bash "$fixture" stop; fi' EXIT
bash "$fixture" start 59333 r56_test r56_relay r56_migrate
bash "$fixture" exercise "$OLD_RELAY" "$NEW_RELAY" "$OLD_MEMORY"
```

The alternate port pair is 59331 and 21841. The default restore port is 21870.
Use only assigned ports. Do not print fixture.keys or run with shell tracing.
The first field is the runtime password, the second the migration password.
Stop invalidates both and removes the container. If interrupted, check for leftover
restore containers before reuse. Never mount an existing volume.

For an independent instance without test data use start, then the following
instead of exercise. Keep the same working directory and stop trap.

```bash
bash "$fixture" old "$OLD_RELAY" "$OLD_MEMORY"
bash "$fixture" acl
bash "$fixture" verify "$OLD_RELAY"
bash "$fixture" apply "$NEW_RELAY"
bash "$fixture" upgrade
bash "$fixture" verify "$NEW_RELAY"
```

The bootstrap admin only provisions isolated roles and database ownership. The
migration login switches to the NOLOGIN schema owner, with CREATE/TEMP in that
database and membership in the non-login retirement definer for initial installation.
The same synthetic owner controls public, memory and shared. This does not prove a
split-owner deployment can migrate. No Memory runtime is started. runtime.sql and
upgrade.sql grant only the database probe paths. They are not service-wide grants.
A real runtime also needs its existing authorized capabilities. Do not grant full
schema DML or IM privileges. Independent verify checks the consumer and capture
contracts. Run scope.sql as the runtime for a read-only post-upgrade check of
columns, indexes, triggers and access. It must produce zero rows.

A per-database dump does not include cluster role memberships. Before applying
Relay DDL to a shared target, the migrator checks the append helper contract,
including the producer owner's effective EXECUTE privilege. It repeats the check
under the capture lock. On prepare_memory_event_capture_required, verify the
Memory helper definition, owners and role memberships against the approved
source. Do not grant the helper to runtime users or PUBLIC.

The rehearsal first publishes synthetic event headers through the compiled journal.
It temporarily renames the append helper to check refusal before Relay DDL,
then restores its name before taking either backup.
It checks one personal and one team-managed outstanding notification, exercises
a blocked startup DDL transaction, two applies, old read-only profile and event
reads, missing grants, real journal claim, duplicate suppression and review-note
readback. Authorization and echo are local test doubles. No dispatch occurs.
Both physical backups are verified and booted in new containers. Logical restore
checks that the candidate migration and online index verifier accept the two exact
PG13.23 cast variants without changing index OIDs or storage. The edd0723a2 rollback
binary still requires the original definitions. Only for that compatibility step,
the disposable copy preserves the two indexes and builds the legacy spellings.
Prefer a verified physical recovery point for rollback to that binary.
Any other mismatch is an error. This is not a production repair script. A pre-upgrade
restore predates revocation, so keep delivery stopped until migration, access
reconciliation and receipt checks complete. No archive recovery or real data volume
is covered. The five optional events indexes are deliberately separate.
