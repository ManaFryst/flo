# Remote access

Flo runs on the host. Use a trusted device and browser: pairing can permit reading, changing and deleting files in the host workspace. Review tool permissions and back up the workspace first. Remote access starts disabled.

## Set up on the host

1. Run Flo as a normal user on Linux with Node 24+, `/usr/bin/setpriv` (util-linux), `/usr/bin/tailscale` and an authenticated root Tailscale daemon. The current adapter requires daemon version **1.104.7**. Enable MagicDNS and HTTPS in your tailnet. The Flo account needs Tailscale operator permission to serve a TCP target. Flo does not install software, authenticate, elevate privileges or edit network policy.
2. **Certificate privacy:** Tailscale manages the HTTPS certificate. Issuance can put the host's full DNS name in public Certificate Transparency logs. Trust every HTTPS service on that hostname: browser cookies span ports. Prefer a dedicated host. Never publish Flo through Funnel or another reverse proxy.
3. Run `npm run build` and start Flo. Even in development the gateway serves compiled files. Rebuild after UI changes. Keep the administrative origin `http://127.0.0.1:5173/`.
4. Open **Settings → Remote**. Refresh, choose an unused port (default 8443) and enable. Check the status. Copy the URL or scan its QR code after approving the intended device. Both contain just the HTTPS address. Only peers visible to the daemon appear. Verify the intended machine using its name, OS and addresses before checking **Approved**.
5. Generate a code for that device. With Tailscale connected there, open the URL and enter the eight digits. If the hostname does not resolve, check that the device accepts Tailscale DNS. Keep the HTTPS hostname for certificate and origin validation. Each code lasts five minutes, permits five attempts and works once. Generating another replaces it. Keep codes out of chat, logs and links.
6. Under **Shared providers**, choose an enabled local provider and select models. Confirm sharing. This saves a separate host copy of the destination, selected models, tool modes and any URL-bound API key in this tab. Share again to replace it after local edits or credential rotation. **Unshare** removes the copy. Reload the device to refresh choices.

For example, `http://127.0.0.1:8097/v1` still refers to the host. The remote browser receives provider labels, IDs and model choices. The backend resolves the destination and credentials for every run. No inference port needs to be exposed.

## Access and recovery

**Upgrading:** approved devices and existing sessions keep their access. Every paired conversation can now change workspace files when the host permits it. Review host filesystem permissions and revoke untrusted sessions before resuming use. Commands and external MCP remain unavailable to paired devices.

- **Sign out** invalidates the current browser session. **Revoke sessions** invalidates all sessions and pending pairing for a device. Uncheck approval to block even the pairing page. Revocation stops affected streams and cancels their runs. Completed side effects cannot be undone.
- **Disable** stops the gateway and clears sessions and codes; approvals and provider shares remain. **Restart** reapplies the port. On startup Flo attempts to restore enabled access. If Serve stops or status checks fail, check login, version, HTTPS, operator permissions, port conflicts and the build, then refresh and restart. A hard process crash can leave a foreground child or stale mapping; inspect `tailscale serve status --json` privately and resolve only the affected mapping. Never reset unrelated services.
- History, reasoning, traces and preferences stay in browser storage for that origin. Changing ports creates a different origin. Sign-out and revocation leave browser data intact; clear site data separately. The host retains its bounded execution journal. On connection loss Flo cancels when it observes the disconnect; it does not attach to old streams or replay actions. Inspect effects before sending again. One run can execute at a time.
- Host state includes `remote.json` in the private Flo data directory (directory 0700, file 0600). Credentials are **unencrypted at rest**. Sessions use 256-bit random tokens with only SHA-256 digests persisted, expire after 30 days and are limited to four per device. The `__Host-flo` cookie is Secure, HttpOnly, SameSite=Strict and host-only. Pairing codes exist only as in-memory digests on the server.

## Trust boundary

Paired browsers can upload and read [media](MEDIA.md) under their current session. The binary upload route has its own file limits; ordinary run limits are unchanged. The host applies the shared model's image and video settings. Re-share after changing them. Revoking a session also ends its access to media.

Flo binds a dedicated IPv4 listener on `127.0.0.1:0` and keeps the OS-assigned port open. It starts [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) in the foreground with `tailscale serve --https=<external-port> http://127.0.0.1:<assigned-port>`. This target works with [Linux operator permissions](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission). Flo rejects occupied ports, Funnel on the selected port and unexpected foreground mappings. No LAN listener, generic proxy, Vite endpoint, administrative API or static workspace is available through this gateway.

`setpriv` sets a parent-death signal on the child without changing privileges. Flo stops only its own child, closes active connections and keeps the port reserved during mapping removal. If removal cannot be verified, the gateway rejects traffic until cleanup can be retried. Abrupt process or daemon failure can still leave a stale mapping. Check Serve status after a crash before reusing ports.

**Local trust:** Any local process can connect to a loopback TCP port and send headers. Before parsing HTTP, Flo looks up the connecting socket in `/proc/self/net/tcp` by its exact reverse address and port pair. It requires a unique established connection with a live inode and UID 0. Missing evidence fails closed. This requires a shared host network namespace, normal host UID mapping and Linux's little-endian IPv4 table format. This proves kernel ownership, not the daemon PID. Trust the host OS, root-owned services, Tailscale operators and Flo's OS account; do not run another privileged proxy to the gateway. Processes running as the owner already have access to local administration and private state. The internal port is not a secret.

The [v1.104.7 proxy implementation](https://github.com/tailscale/tailscale/blob/v1.104.7/ipn/ipnlocal/serve.go) preserves the incoming Host for TCP and overwrites `X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For` for HTTPS. Flo checks both host fields against the exact MagicDNS authority and requires HTTPS, a single source, the expected live mapping, a unique visible node and matching WhoIs stable ID and address. User headers grant nothing. API calls require same-origin fetch metadata and a custom header; POST also requires the HTTPS Origin. The gateway limits connections to 32 and requests to 180 per source per minute; run bodies are limited to 2 MB.

Approval follows the stable node ID within the stable tailnet across renames, address changes and key rotations. A replacement needs fresh approval. Observed removal clears the grant. A different tailnet blocks the old grants; disabling and enabling on the new tailnet clears them and the old shares. Only approved devices can load pairing assets. Chat requires a valid device-bound session. Identity is rechecked before inference, preparation and dispatch and every three seconds during streams. Daemon outages can take a check interval plus CLI timeouts to interrupt a stream.

Paired sessions can use host-enabled web tools and primary workspace tools with loopback inference. Existing restrictive policies still apply. Protected paths, extra scopes, scope expansions, disclosure of workspace context through web tools, external MCP, command execution and persistent permission changes require local use. One-shot approvals can be allowed or denied on the device. See [filesystem](FILESYSTEM.md), [search](SEARCH.md) and [command restrictions](SANDBOX.md).

Paired devices may load eligible approved skills as context only with loopback
inference. They cannot create drafts or approve, reject, disable, delete or
otherwise manage skills. Private catalog entries are omitted from off-loopback
inference. Disclosure approval for sending loaded skill content applies only
with off-loopback inference, and only a local user can grant it. Sent answers
and quotes remain in browser history. See [Skills](SKILLS.md).

## Acceptance

Run `node --test tests/{tailnet,remote,command-results}.test.mjs`. Synthetic CLI and gateway fixtures do not validate the installed daemon's live proxy behavior. Before relying on a deployment, verify the actual HTTPS mapping, pairing, streaming, physical keyboard resizing, disconnects and revocation with an explicitly approved device. Recheck proxy behavior before supporting another version.
