# Shuttle

End-to-end encrypted sync for Obsidian vaults through your own server.
The goal is feature, performance and usability parity with Obsidian Sync.

Status: early release (0.1). The plugin and server work end to end, but keep a backup of your vault while you try it.
Syncing through S3-compatible storage without a server is planned but not implemented yet.

## How it works

- Every device encrypts notes and attachments before they leave it. The server stores ciphertext and never sees your encryption password.
- The server is one small Docker container with a SQLite database. Devices keep a WebSocket open and get changes within seconds.
- Several devices can edit at once; text conflicts are merged, others keep both versions.

## 1. Run the server

You need a machine with Docker that your devices can reach, and an HTTPS address for it.

```sh
mkdir shuttle && cd shuttle
curl -fsSLO https://raw.githubusercontent.com/wangyu92/shuttle/main/deploy/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/wangyu92/shuttle/main/deploy/Caddyfile
curl -fsSL -o .env https://raw.githubusercontent.com/wangyu92/shuttle/main/deploy/.env.example
# edit .env: SHUTTLE_PUBLIC_URL (and SHUTTLE_DOMAIN for the https profile)
```

Pick one way to get HTTPS:

| Your situation | Command |
|---|---|
| A domain pointing at this machine, ports 80 and 443 open | `docker compose --profile https up -d` (Caddy gets a Let's Encrypt certificate) |
| You already run a reverse proxy (nginx, Traefik, Synology DSM, Tailscale serve) | `docker compose up -d`, then proxy your HTTPS address to `127.0.0.1:8787` with WebSocket upgrade allowed |
| Private network only (for example Tailscale) | `docker compose up -d`, then `tailscale serve --bg 8787` gives the server an HTTPS address inside your tailnet |

To check the address, open `https://<your address>/v1/health` in a browser on another device. It should show `"ok":true`.

### Tailscale, step by step

No domain and no open ports are needed, but every device that syncs must run Tailscale.

1. Install Tailscale on the server and on your devices, and sign in to the same tailnet.
2. In the Tailscale admin console, on the DNS page, turn on MagicDNS and HTTPS certificates.
3. In `.env`, set `SHUTTLE_PUBLIC_URL` to the server's tailnet address, for example `https://myserver.tail1234.ts.net`.
4. Run `docker compose up -d`, then `tailscale serve --bg 8787`. `tailscale serve status` shows the address. It keeps working after a reboot.

### Synology DSM 7, step by step

You need Container Manager (or the older Docker package), SSH access, and a host name that points at your NAS. On DSM, `docker` commands usually need `sudo`.

1. Over SSH, make a `shuttle` folder inside your `docker` shared folder, download the files above into it, set `SHUTTLE_PUBLIC_URL` in `.env`, and run `sudo docker compose up -d`. Do not use the `https` profile: DSM already uses ports 80 and 443.
2. Control Panel > Login Portal > Advanced > Reverse Proxy > Create. Source: `HTTPS`, your host name, port `443`. Destination: `HTTP`, `localhost`, port `8787`.
3. In the same rule, open **Custom Header** and choose Create > **WebSocket**. Without it, change notifications cannot connect.
4. Control Panel > Security > Certificate: add a certificate for the host name (Let's Encrypt works), then under **Settings** assign it to the reverse proxy rule.
5. To sync away from home, forward port 443 on your router to the NAS.

## 2. First device: set up the server from Obsidian

A new server has no account. It prints a one-time setup code in its log:

```sh
docker compose logs shuttle | grep SETUP
```

In Obsidian: install Shuttle, open its settings, choose **Set up**, enter the server address, choose **New server: first-run setup code**, and enter the code with the username and password you want for the server.
The same screen then creates the remote vault and its encryption password.
The code works once; after that the server only accepts sign-ins and enrollment codes.

## 3. More devices

On a device that is already set up: settings, **Add device**. It shows a QR code and an enrollment code valid for 15 minutes.
Scan the QR code with the new device, or paste the link or code into **Set up** there, then enter the vault's encryption password.

## Getting older text back

From plugin version 0.2:

- **Version history**: in a note's file menu or the Shuttle status menu. It lists the saved versions with time and device, compares one with the current text, and restores it. The text you replace stays in the history.
- **Deleted files**: in the Shuttle status menu or the settings. Select files and restore them.
- **Change encryption password**: in the settings under Advanced. If you forgot the password, any device that is still unlocked can set a new one. This does not lock out a lost device; revoke that device as well.

The server keeps old versions and deleted files for a limited time; the dialogs show how long.

## Installing the plugin

In Obsidian: Settings > Community plugins > Browse, search for **Shuttle**, then install and enable it.

To try pre-release versions, use [BRAT](https://github.com/TfTHacker/obsidian42-brat) and add the repository `wangyu92/shuttle`.

## Server administration

The container includes `shuttle-admin`:

```sh
docker compose exec shuttle shuttle-admin status
docker compose exec shuttle shuttle-admin user list
docker compose exec shuttle shuttle-admin enroll-code --user <name> --ttl 15m
docker compose exec shuttle shuttle-admin devices list
docker compose exec shuttle shuttle-admin devices revoke <deviceId>
```

### Back up

Copy the data with the server stopped. Devices keep working offline and catch up when it is back.

```sh
docker compose stop shuttle
docker compose cp shuttle:/data ./shuttle-backup-$(date +%Y%m%d)
docker compose start shuttle
```

The server also keeps a daily copy of its database (7 days) under `/data/backups`. That copy does not include the encrypted file contents in `/data/vaults`, so it is not a full backup.
Your encryption password is not in any backup, and the server cannot recover it.

### Restore

This puts a full backup back, on the same machine or on a new one that already has `docker-compose.yml` and `.env`.

1. Only if the old server still has data: stop it, copy that data somewhere safe as in "Back up", then empty the volume. Do not copy a backup over existing data.

```sh
docker compose stop shuttle
docker compose run --rm --no-deps --user root --entrypoint sh shuttle -c 'rm -rf /data/*'
```

2. Copy the backup in, give the files to the server's user, and start:

```sh
docker compose create shuttle
docker compose cp ./shuttle-backup-20260101/. shuttle:/data
docker compose run --rm --no-deps --user root --entrypoint chown shuttle -R node:node /data
docker compose up -d shuttle
```

Do not skip the `chown` line: without it the server cannot write its data. Version 0.2.0 then starts but saves nothing; newer versions refuse to start and say why.

3. Each device notices that the server went back in time and pauses. Choose **Server was restored: accept** on the device with the newest notes first, wait until it is synced, then on the others.

Notes changed since the backup are uploaded again from your devices. Notes you deleted since the backup can come back.
If you had removed a device since the backup, check `shuttle-admin devices list` and revoke it again.

### Update

Server versions are the `server-v*` tags in this repository; they are separate from plugin versions.

1. Make a backup as above.
2. In `.env`, set `SHUTTLE_VERSION` to the new version, for example `SHUTTLE_VERSION=0.2.0`.
3. Run:

```sh
docker compose pull shuttle
docker compose up -d shuttle
docker compose exec shuttle shuttle-admin status
```

## What is in this repo

| Package | Purpose |
| --- | --- |
| `packages/plugin` | The Obsidian plugin |
| `packages/server` | Sync server (AGPL-3.0-only) |
| `packages/headless` | Command-line client for servers and NAS boxes (mirrors a folder, no Obsidian needed) |
| `packages/engine`, `packages/crypto`, `packages/protocol`, `packages/adapter-*` | Sync engine, encryption, wire format and remote adapters |
| `packages/sim`, `packages/testkit`, `packages/spike` | Simulator, test helpers and a platform probe |
| `deploy/` | Docker Compose example for the server |

## Network use and accounts

- Shuttle needs a sync server that you run yourself (section 1). There is no hosted service and no payment.
- An account on that server is required: the first device creates it with the server's setup code, other devices join with an enrollment code.
- The plugin contacts only the server addresses you enter, to upload and download your encrypted files and to receive change notifications over a WebSocket.
- Shuttle has no telemetry and no ads. It reads and writes files only inside your vault, including its configuration folder.
- Settings sync can copy other community plugins' files (code and settings) between your devices. It is off by default and is turned on per device; Shuttle never downloads or updates its own code.

## License

MIT for everything except `packages/server`, which is AGPL-3.0-only. See `LICENSE`, `LICENSE-AGPL` and `NOTICE.md`.
