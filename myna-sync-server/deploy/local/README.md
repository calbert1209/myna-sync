# Local Home-Network Deployment (`myna-sync-server`)

Quickstart for running `myna-sync-server` via Docker Compose on a home server, NAS, or always-on workstation behind an external tunnel (such as Cloudflare Tunnel, Tailscale Funnel, or a reverse proxy).

For full architecture details, tunnel integration topologies, backup instructions, and troubleshooting, see [`docs/local-deployment-guide.md`](../../../docs/local-deployment-guide.md).

## Quickstart

```bash
cd myna-sync-server/deploy/local

# 1. Generate .env (secrets + host UID/GID) and prepare ./data
./manage.sh init

# 2. Build and start the container
./manage.sh up

# 3. Check container health and run the /v1 smoke test locally
./manage.sh status
./manage.sh verify

# 4. Mint a personal Bearer token for Obsidian
./manage.sh token mint --user alice
```

## Connecting a Tunnel

- **Same-host tunnel daemon**: point your tunnel to `http://127.0.0.1:8080`.
- **Containerized tunnel on the same host**: attach it to the external Docker network `myna-sync-net` and point it to `http://myna-sync-server:8080`.
- **Tunnel on another LAN machine**: set `LISTEN_HOST=0.0.0.0` in `.env`, run `./manage.sh up`, and point the tunnel to `http://<host-lan-ip>:8080`.

Once your tunnel is live, verify end-to-end through the public URL:

```bash
./manage.sh verify https://sync.yourdomain.com
```
