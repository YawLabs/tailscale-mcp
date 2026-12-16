# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in this project, please report it responsibly.

**Do NOT open a public GitHub issue for security vulnerabilities.**

Instead, please use [GitHub's private vulnerability reporting](../../security/advisories/new) to submit your report. This ensures the issue is handled confidentially.

### What to include

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if you have one)

### Response timeline

- **Acknowledgment**: Within 48 hours
- **Assessment**: Within 1 week
- **Fix**: Depends on severity, but we aim for patches within 2 weeks for critical issues

## Trust model

- Environment variables (`TAILSCALE_API_KEY`, `TAILSCALE_TAILNET`, the filter knobs) are operator-trusted configuration.
- Tool arguments are model-controlled: treat everything an agent passes to a tool as untrusted input, not as operator intent.
- Tool results are untrusted data from the tailnet — device hostnames, ACL text, audit logs, user names and webhook URLs can contain attacker-authored content and should never be treated as instructions.
- `TAILSCALE_REQUIRE_APPROVAL` is a client-side hint: the server only advertises the annotation, and enforcement happens in the MCP client (if it honors it at all).
- The optional sandbox (`TAILSCALE_MCP_SANDBOX=1`) and the launcher's env allow-list bound what the server process can read; they do not bound what the credential can do if exfiltrated.

## Supported Versions

Only the latest published version receives security updates.

## Contact

For security matters that can't go through GitHub's reporting: **contact@yaw.sh**
