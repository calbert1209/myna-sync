# `myna-sync-server` Deployment Index

Choose the deployment target for your environment:

- **[`./gcp/`](./gcp/README.md)** — Google Cloud Platform (Cloud Run + Google Cloud Storage + Secret Manager).
- **[`./local/`](./local/README.md)** — Local home-network deployment via Docker Compose (designed to run behind an external tunnel such as Cloudflare Tunnel, Tailscale Funnel, or a reverse proxy).
- **[`./verify_e2e.sh`](./verify_e2e.sh)** — Shared `/v1` HTTP end-to-end smoke test script used by both GCP and local setups.
