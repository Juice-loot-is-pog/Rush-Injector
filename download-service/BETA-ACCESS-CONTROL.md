# Owner Beta access control

Rollout on 2026-11-29: service version `262bface-a599-45cf-8e4c-f6c03249f0d0`
is deployed and `SIGNING_KEY_V2_JWK` is installed. `BETA_ACCESS_POLICY` remains
unset (emergency control off). No account keys were revoked.

`BETA_ACCESS_POLICY` is a Cloudflare Worker secret, controlled through your
Cloudflare account. No shared admin password or remote command is embedded in
the DLL. The switch only denies Rush access; it does not terminate Minecraft,
delete files, or perform arbitrary commands. It is OFF when the secret is unset.

Deploy the tested service code before using this setting. Run these commands
from this download-service directory with your authenticated Cloudflare CLI.

## New release signing prerequisite

Beta v2.86 sends `X-Rush-Grant: 2` and accepts only kid 1 signatures. Before
distributing it, install the existing kid 1 private JWK as the Worker secret
`SIGNING_KEY_V2_JWK`, then deploy this service. Pipe the file directly into the
CLI rather than printing or pasting the private key into chat:

```powershell
Get-Content -Raw -LiteralPath 'C:\Users\butte\Documents\Rush-Secrets\license-signing-key-kid1\signing-private-key.jwk.json' | npx.cmd wrangler secret put SIGNING_KEY_V2_JWK
npx.cmd wrangler deploy
```

The existing `SIGNING_KEY_JWK` is preserved for older legitimate clients.
Modern requests never fall back to it. If the new secret is absent or invalid,
the next Beta refuses the unsigned response, so finish this rollout before
distributing the new DLL. Uploading the new secret alone does not block old users.

## Emergency policy

To disable one release, run `npx.cmd wrangler secret put BETA_ACCESS_POLICY`
and paste this JSON at its prompt:

```json
{"disabled":false,"blocked_versions":["Beta v2.86"]}
```

To disable all Beta access, use the same command and this JSON:

```json
{"disabled":true,"blocked_versions":[]}
```

To restore normal access, run `npx.cmd wrangler secret delete BETA_ACCESS_POLICY`.
Setting `{"disabled":false,"blocked_versions":[]}` also restores access.
Do not use malformed JSON: it denies Beta authentication until repaired.
Admin access and public Alpha access remain available for recovery.

Login and status receive HTTP 403 on a deliberate block. Unmodified running
clients lock at their next status check (normally within two minutes, plus
request time). An unreachable server cannot renew the new build's local lease
beyond five minutes after its last successful validation. Restoring the switch
allows the user to sign in again. Existing keys and account records are preserved.

Downloads and shared services also reject blocked Beta credentials. Exact
version matches rely on `X-Rush-Version`: a modified client can spoof or omit
that header. A selective version block also blocks legitimate users of that
version. Use existing per-key revocation for a confirmed leaked credential.
This switch cannot disable an older cracked DLL that removed server checks.
