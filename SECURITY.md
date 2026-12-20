# Security Policy

## Security & Privacy Model

**Px** is designed to be offline-first and local-only:

- The local web server binds strictly to loopback (`127.0.0.1`) and does not accept external network connections.
- Image framing, color correction, histogram computation, and JPEG/PNG/PDF export run locally in your browser via HTML5 Canvas with **zero external runtime dependencies** and **zero telemetry**.
- All file read/write endpoints enforce strict path sanitization so reads and writes stay confined to `photos/`, `exports/`, and `.tray/`.

## Supported Versions

Security fixes are applied to the latest commit on the `main` branch.

## Reporting a Vulnerability

If you discover a security issue (such as a path traversal bug, XSS vector, or unsafe file-handling edge case), please report it privately rather than opening a public issue:

1. Go to the **Security** tab of [kartik0trivedi/Px](https://github.com/kartik0trivedi/Px/security/advisories).
2. Click **Report a vulnerability** to open a private GitHub Security Advisory.

Please include steps to reproduce and any relevant request/file details. We will acknowledge reports promptly and release a fix on `main`.
