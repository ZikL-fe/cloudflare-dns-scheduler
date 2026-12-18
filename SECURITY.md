# Security Policy

## Reporting a vulnerability

Please report security issues privately through GitHub's **Report a vulnerability** feature (Security → Advisories) rather than opening a public issue. Include reproduction steps and affected versions. Please allow reasonable time for a fix before public disclosure.

## Security model

TempoDNS is a single-administrator control plane for Cloudflare DNS records. It is intended to be exposed only over HTTPS, behind a TLS-terminating reverse proxy such as Caddy, with the container port bound to loopback.

### Authentication and sessions

- Administrator account is created on first run using a high-entropy `BOOTSTRAP_TOKEN`; there is no default account or password.
- Passwords are hashed with Argon2id (64 MiB, 3 iterations, per-password salt) and must meet a 12+ character, three-character-class policy.
- TOTP (RFC 6238, 6 digits, 30-second period) is mandatory. Enrollment must be confirmed with a valid code before a session is issued. Time steps are single-use to prevent replay.
- Eight high-entropy single-use recovery codes are generated at enrollment and can be regenerated from Security Settings after re-authentication with password + TOTP.
- Session tokens and MFA challenge tokens are 256-bit random values stored only as SHA-256 hashes. Session cookies are `HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-` prefixed in production, with absolute TTL and idle timeout.
- CSRF: authenticated mutations require a per-session CSRF token in `X-CSRF-Token`; Origin / Sec-Fetch-Site checks and strict JSON content-type are enforced for all mutations. Login and MFA endpoints are rate-limited and IP/account throttled with progressive lockout.
- Password changes revoke every active session.

### Secrets at rest

- Cloudflare API tokens, TOTP secrets and the Bark Device Key are encrypted with AES-256-GCM using a 256-bit key from `MASTER_ENCRYPTION_KEY`.
- Each ciphertext uses a fresh 96-bit random IV and authenticated associated data bound to the record identity; tampering or moving ciphertext between records fails authentication.
- API responses only return the last four characters of a Cloudflare token or Bark Device Key. Tokens, passwords, TOTP secrets, recovery codes and Bark Device Keys are never written to audit logs or switch logs.
- The SQLite database file is created with mode `0600`; in Docker it lives in a named volume and the process runs as unprivileged `node` with all Linux capabilities dropped, a read-only root filesystem, `no-new-privileges`, and a PID limit.

### Application hardening

- All writes are validated with Zod schemas plus strict record-type-specific validation (IPv4, canonical IPv6, CNAME hostname; TTL allow-list; IANA timezone; HH:MM; weekdays; limits).
- Outbound integrations are restricted: Cloudflare API base URL is fixed (operator-only env override), DNS verification queries only the fixed public Cloudflare and Google DoH endpoints, and the administrator-supplied Bark server URL is validated to http(s) public origins only (credentials, query strings, localhost, private/loopback/link-local IP literals and `.local/.internal` names are rejected; URL credentials are forbidden). All outbound requests have timeouts. Zone/record IDs must be 32 hex characters.
- Bark alert bodies never include Device Keys or Cloudflare API tokens; only target names, record names, DNS values and error details are sent. Bark delivery failures are recorded in audit logs and switch logs.
- Strict Content-Security-Policy (`script-src 'self'`, no external origins), HSTS and `upgrade-insecure-requests` in production, frame-ancestors `none`, `nosniff`, no-referrer, COOP/CORP, no-store on API responses, and no CORS headers.
- Login failures, MFA failures, configuration changes, DNS updates, failures and recoveries are written to a persistent audit log.
- Scheduler applies changes only when the live record differs from the desired value and re-checks Cloudflare for external drift. Failed writes use capped exponential backoff.

### Operational guidance

- Generate independent random values for `MASTER_ENCRYPTION_KEY` and `BOOTSTRAP_TOKEN` on the server; store `.env` with mode `0600` and never commit it.
- Use a Cloudflare API token scoped to only the required zone(s) with `Zone → Zone → Read` and `Zone → DNS → Edit`.
- Back up the database volume and keep `MASTER_ENCRYPTION_KEY` safe separately: without it, stored tokens cannot be decrypted and must be re-entered.
- Serve the app exclusively through HTTPS. The shipped Compose file binds the container to `127.0.0.1` for Caddy or another reverse proxy to terminate TLS.
- Keep dependencies updated (`npm audit`, Dependabot) and rotate Cloudflare tokens and the administrator password periodically.
