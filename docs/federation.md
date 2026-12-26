# Federation and connectors

Use federation to exchange selected evidence between independently managed
workspaces. Use a connector to bring an external source into one workspace.
Neither requires a hosted account. The [local guide](guide.zh-CN.md) describes
how to initialize an instance and inspect its evidence.

## Directory exchange

Run the first command in the publishing workspace. Run the next two in the
receiving workspace. Both users need access to the same directory. Review the
preview and the directory contents before applying anything.

```sh
business-wiki-oss federate publish --directory "/path/to/exchange"
business-wiki-oss federate pull --directory "/path/to/exchange"
business-wiki-oss federate pull --directory "/path/to/exchange" --apply
```

With an empty `federation.team_id` the sender creates a **plaintext** `.bwk`
file, mode `0600`. Add `--group-readable` for `0640` only in a group you trust.
The command preserves the existing directory permissions. Provide a real
directory on a filesystem that supports hard links for atomic publication.
Each receiver reads all matching plaintext packages and deduplicates evidence.

- The default scope is `workspace`. Repeat `--scope` to select additional
  scopes explicitly. For example, `--scope personal` selects only personal
  pages. Review what you share with each audience.
- Packages contain page snapshots, referenced sources including original
  files, source links and provenance. Excluding raw events does not remove
  private information present in those sources. `--include-events` also sends
  referenced events, which may contain transcripts or local paths.
- Check `safe_to_apply`, `packages[].preview` and any per-package errors.
  Preview is read-only. `--apply` reads the directory or remote again, so
  coordinate writes while reviewing sensitive packages.
- Applying an accepted package queues evidence for local compilation. A
  matching local page keeps its own content. The imported snapshot is for
  comparison. A different payload with the same immutable source or event ID
  blocks that package. Previously accepted packages stay accepted.
- On failure, inspect the reported item, resolve the trust, access or source
  conflict, and preview again. Keep the original evidence intact. An unsafe
  apply exits nonzero. A preview can succeed as a command with
  `safe_to_apply: false`.

## Signed and encrypted exchange

For protected directories and HTTPS, configure both endpoints under
`federation` in their private `config.json`. Store secrets outside source
control, input directories and shared folders.

1. Generate a separate signing pair for each publisher. Existing files are
   protected from overwrite. Only distribute the public key. Check its
   `key_id` over a trusted channel before adding it to a receiver.
2. Supply the same random 32-byte content key as 64 hexadecimal digits or
   Base64 to authorized clients through the environment. A secret manager
   can capture the output of `openssl rand -base64 32` once per trust group.
   Keep the content key and signing keys off the relay.
3. Use the same `team_id` and distinct `member_id` values. Configure the
   sender's default audience and the receiver's local roles. The sender
   requires its private key. The receiver needs a local copy of each trusted
   public key. Both key files must belong to their local user. Private key
   files require owner-only access.

```sh
umask 077
mkdir -p "$HOME/.config/wiki-federation"
business-wiki-oss federate keygen \
  --private-key "$HOME/.config/wiki-federation/publisher.pem" \
  --public-key "$HOME/.config/wiki-federation/publisher.pub"
```

This example shows a workspace that can publish and receive. Replace the file
paths, key ID and HTTPS origin. Key paths in the workspace configuration can
be absolute or relative to the workspace. Omit `remotes` for directory use.

```json
{
  "federation": {
    "team_id": "garden",
    "member_id": "greenhouse",
    "member_roles": ["gardener"],
    "default_roles": ["gardener"],
    "signing_private_key": "/path/to/private/publisher.pem",
    "encryption_key_env": "BUSINESS_WIKI_OSS_FEDERATION_KEY",
    "trusted_publishers": [
      { "key_id": "<key_id from keygen>", "public_key": "/path/to/trusted/publisher.pub" }
    ],
    "remotes": [
      {
        "id": "garden-relay",
        "url": "https://relay.example.org:8780",
        "authorization_env": "GARDEN_RELAY_TOKEN"
      }
    ]
  }
}
```

A configured team selects protected `.bwkf` directory files. Each file uses
the shared content key, an Ed25519 publisher signature and an authenticated
header. The team, publisher ID, audience, scope, sequence and timestamps
remain visible. Treat the directory and relay database as private.

```sh
business-wiki-oss federate publish --directory "/path/to/protected" --member greenhouse
business-wiki-oss federate pull --directory "/path/to/protected"
business-wiki-oss federate pull --directory "/path/to/protected" --apply
```

`default_members` and `default_roles` describe the default audience. If both
are absent, the default is role `member`. Each `--member ID` or `--role ROLE`
can be repeated. Supplying any of these flags replaces the entire default
audience for the publication. A matching member **or** role grants access.
An empty audience is rejected.

The receiving application checks the signed audience against its local
configuration. People who control a client and have the same content key
share a trust boundary. For mutually untrusted groups use separate teams,
keys, directories and relay permissions. A denied item blocks further
application in that feed, so keep each feed readable by its intended users.

## Operate an HTTPS relay

The self-hosted relay stores envelopes and returns an ordered feed. It
authorizes reads and writes separately by token and team. Clients verify
publisher identity, audience, integrity and package contents on receipt.

Use a private server directory and a dedicated database path. Give every
client a different high-entropy token. Set `GARDEN_RELAY_TOKEN` to the raw
token in that client's environment. Federation adds the `Bearer` prefix.
To generate the server's digest from an environment value without printing
the token, run the following locally.

```sh
node --input-type=module -e '
  import { createHash } from "node:crypto"
  const token = process.env.GARDEN_RELAY_TOKEN
  if (!token) throw new Error("Missing client token")
  console.log(createHash("sha256").update(token).digest("hex"))
'
```

Replace the two digests with the corresponding 64-character lowercase
hexadecimal values. Use a certificate valid for the address clients use.
Paths in `server.json` resolve from the server process working directory.
The loopback example assumes the relay runs on the same host. To accept
connections from other machines, choose an appropriate bind address, TLS
certificate, firewall policy and matching HTTPS origin.

```json
{
  "host": "127.0.0.1",
  "port": 8780,
  "database": "./private/relay.sqlite",
  "tls_cert": "./private/server.crt",
  "tls_key": "./private/server.key",
  "max_items_per_pull": 50,
  "requests_per_minute": 120,
  "clients": [
    {
      "id": "publisher",
      "token_sha256": "<digest of publisher token>",
      "team_ids": ["garden"],
      "can_publish": true,
      "can_read": false
    },
    {
      "id": "greenhouse",
      "token_sha256": "<digest of reader token>",
      "team_ids": ["garden"],
      "can_publish": false,
      "can_read": true
    }
  ]
}
```

```sh
chmod 700 ./private
chmod 600 ./private/server.json ./private/server.key
business-wiki-oss federate serve --config ./private/server.json
```

`GET /healthz` reports liveness. Verify delivery separately by publishing and
pulling. A private CA can be trusted for an individual CLI process with
`NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. Keep certificate verification enabled.
Plain HTTP is limited to loopback. The server only supports one active TLS
pair at a time. To narrow access, atomically replace the private configuration
file. Each transfer reads the current clients, allowed teams and limits.
An upload is checked again after the body arrives. Missing or invalid policy
blocks transfers until fixed. Restart after changing the database, listener
or TLS settings. Withdrawing a grant stops subsequent transfers. It cannot
recall a download or erase evidence, local indexes or derived knowledge in
an independent recipient library. Review those copies with each operator.
Use a separate library for material with a different readership.

```sh
business-wiki-oss federate publish --remote garden-relay --role gardener
business-wiki-oss federate pull --remote garden-relay
business-wiki-oss federate pull --remote garden-relay --apply
```

The v1 server uses `/v1/federation/packages` at the HTTPS origin. A POST
carries a `business-wiki-federation-envelope` with `format_version: 1` and the
package ID as the idempotency key. The same bytes return the same cursor.
Conflicting submissions return HTTP 409. A fresh CLI publication creates
a new signed package. A GET uses `team_id` and `cursor`. Apply advances the
stored position through successfully accepted packages. Repeat preview and
apply until `packages` is empty. Directory receipts track each signer's
sequence independently, including late arrivals.

A custom v1 relay must confirm `accepted: true` and return an `items` array
for reads. Each item needs an advancing `cursor` and `envelope_base64`.
Opaque continuation strings are supported. The built-in relay also reports
`team_id` on reads, plus `package_id` and `envelope_sha256` for each receipt
or item. Any supplied metadata must agree with the transfer. The receiver
always verifies the signed envelope, including its team and package digest.

## Connector SDK

Put connector definitions under `connectors.plugins` in the instance's
private `config.json`. Choose a stable, unique ID per source. Use
`"enabled": false` to run a connector manually first. A Worker run collects
enabled connectors before processing queued evidence. Explicit
`connector run --id` works for disabled entries too.

```json
{
  "connectors": {
    "plugins": [
      {
        "id": "inbox",
        "type": "directory",
        "path": "knowledge-inbox",
        "recursive": true,
        "max_files": 500,
        "max_file_bytes": 20971520
      },
      {
        "id": "catalog",
        "type": "http-feed",
        "enabled": false,
        "url": "https://feed.example.org/garden",
        "authorization_env": "GARDEN_FEED_AUTH",
        "max_response_bytes": 16777216,
        "max_items": 500,
        "timeout_seconds": 60
      },
      {
        "id": "nursery",
        "type": "process-v1",
        "enabled": false,
        "executable": "/path/to/owned/nursery.mjs",
        "sha256": "<lowercase SHA-256 of the executable>",
        "args": [],
        "environment": [],
        "timeout_seconds": 120,
        "max_output_bytes": 16777216,
        "max_items": 500
      }
    ]
  }
}
```

```sh
mkdir -p knowledge-inbox
printf '%s\n' 'Inspect new seedlings every Monday.' > knowledge-inbox/seedlings.md
business-wiki-oss connector list
business-wiki-oss connector run --id inbox
```

### Directory

The default `allowed_root` is the workspace. Relative paths resolve from
that workspace. To collect from elsewhere, set an explicit narrow
`allowed_root` and a `path` inside it. Use a dedicated input directory.
A recursive scan skips symlinks, Git metadata and Wiki instance directories.
Changes are checkpointed after successful ingestion. A file that exceeds
the size limit can be retried after the source or limit changes. Bounded
scans continue in deterministic batches. Inspect `errors` and `has_more`.

### HTTP feed

Serve a JSON array of items or an object with an `items` array over HTTPS.
The optional `authorization_env` names a variable holding the **entire**
Authorization header value, including any scheme. Redirects are disabled.
The runtime bounds the response before parsing. It uses ETag revalidation
after ingesting a complete response. Keep the response stable across
batches. Changed bytes restart the scan and evidence deduplication handles
already accepted content.

### Process protocol

Use a regular executable owned by the current user with no group or public
write permission. The runtime checks its SHA-256, starts it directly in
the workspace without a shell, and consumes one JSON item per stdout line.
Send diagnostics to stderr, omit secrets and exit zero on success.
A connector runs with the operating system permissions of the local user.
Review the executable, interpreter and imports before enabling it.

An executable `nursery.mjs` can contain this complete example.

```js
#!/usr/bin/env node
const checkpoint = JSON.parse(process.env.BUSINESS_WIKI_OSS_CONNECTOR_CHECKPOINT)
if (!checkpoint.completed_at) {
  console.log(JSON.stringify({
    external_id: "bed-7",
    version: "1",
    title: "Bed seven",
    kind: "reference",
    original_uri: "garden://beds/7",
    text: "The west bench has a separate irrigation valve."
  }))
}
```

```sh
chmod 700 /path/to/owned/nursery.mjs
node --input-type=module -e '
  import { createHash } from "node:crypto"
  import { readFileSync } from "node:fs"
  console.log(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"))
' /path/to/owned/nursery.mjs
# Copy the digest into the plugin definition, then run twice.
business-wiki-oss connector run --id nursery
business-wiki-oss connector run --id nursery
```

The child receives `PATH`, `BUSINESS_WIKI_OSS_BRAIN_INTERNAL=1`, the
allowlisted `environment` values and these protocol fields.

| Field | Meaning |
| --- | --- |
| `BUSINESS_WIKI_OSS_CONNECTOR_ID` | The plugin's configured ID |
| `BUSINESS_WIKI_OSS_CONNECTOR_CHECKPOINT` | JSON, initially `{}`. A complete run supplies `completed_at`, `output_hash` and `item_count` to the next invocation. |
| `BUSINESS_WIKI_CONNECTOR_ID`, `BUSINESS_WIKI_CONNECTOR_CHECKPOINT` | Compatibility aliases generated from this invocation's ID and checkpoint. Other inherited variables from the older `BUSINESS_WIKI_` namespace are excluded. |

When a run exceeds `max_items`, the executable sees its previous completed
checkpoint again. Reproduce the same output until all batches succeed.
The runtime resumes only an identical output. A process failure or invalid
item leaves the last completed checkpoint available for retry. Pin a new
digest after reviewing each executable update.

### Shared item format

HTTP and process items require `external_id` and `original_uri`. Include
`version`, `title` and `kind` for provenance. Use either `text` or
`bytes_base64` with `filename` and optional `media_type` for binary data.
Optional `metadata` must be an object. Provide stable IDs and version
changes, avoid credentials in URIs or metadata, and inspect individual
errors even if other items in the batch succeeded.

## Reproduce the end-to-end checks

Use the matching source checkout, Node.js 22.17 or newer, npm and an
`openssl` executable. Build before running either command. The tarball
variant installs a local candidate offline and verifies its name and
version against the checkout. Fixture seeding and inspection use the
compiled source modules. CLI calls and the relay use the selected runtime.

```sh
npm run build
node scripts/rehearse-federation.mjs
node scripts/rehearse-federation.mjs --tarball /path/to/candidate.tgz
```

The rehearsal creates two synthetic workspaces, a short-lived certificate,
a loopback TLS relay and feed, and a standalone process connector. It
exercises approved and denied transfers, conflicts, restart, retries,
duplicate handling and bounded batches. The script prints a JSON receipt
and removes the temporary workspaces. It never changes the system trust
store.
