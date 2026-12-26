# Planar relay

Blind mailbox for flights shared between friends. No account: a phone leaves an encrypted packet, a friend's phone picks it up. The relay never has the key.

The exchange is described in [docs/protocol.md](docs/protocol.md).

## What it knows

| | |
|---|---|
| **Cannot read** | flights, airports, dates, names |
| **Keeps** | encrypted packets and their revision number, SHA-256 of random tokens and of the invitation, the *day* the friend joined and each side last came, and when a link expires until it is used |
| **Sees without keeping** | IP addresses, held in memory as keyed hashes to limit abuse |
| **Logs** | totals once an hour; no address, no identifier |

Cloudflare, in front, ends the TLS connection: it sees addresses, times, sizes, and the tokens and invitations that the apps send. It does not see the key either, so it cannot read the flights.

Erased automatically: an invitation not used after 7 days, a space whose owner or friend has not come for a year. Once a space is ended, however it happened, its packets are erased at once. Its random identifier, its hashes, its dates and who ended it stay for 60 days, so that the other phone can be told.

## Run it

1. In Cloudflare, create a tunnel whose public hostname points to `http://relay:8080`.
2. `cp .env.example .env`, `chmod 600 .env`, then paste the tunnel token.
3. `docker login ghcr.io`, then `docker compose up -d`. Or, from this repository, `docker compose up -d --build`.

In Cloudflare, leave caching, Rocket Loader, Web Analytics and bot challenges off for this hostname: apps cannot answer a challenge, and the invitation page runs no script but its own.

Nothing needs to be backed up: phones can upload everything again.

| Variable | Default | |
|---|---|---|
| `RELAY_CLIENT_IP_HEADER` | none | header in which the proxy gives the visitor's address. Set it **only** when nothing can reach the relay without the proxy |
| `RELAY_APPLE_APP_IDS` | none | apps that open invitation links, `TEAMID.bundle.id` |
| `RELAY_PRIVACY_URL` | none | privacy policy linked from the invitation page: that of whoever runs this relay |
| `RELAY_MAX_STORAGE_MB` | 1024 | |
| `RELAY_MAX_SPACES` | 20000 | |

## How it is protected

- No dependency at run time: Node.js only.
- The image has no shell. The process runs without privileges, on a read-only disk, and Node.js itself forbids it to start a program or to open a file outside `/app` and `/data`.
- With `compose.yaml`, the relay has no route to the Internet and no open port.
- A wrong space, token or invitation gives the same answer.
- Deleted packets are overwritten in the database file. Snapshots of the disk made by the NAS are out of its reach: exclude the `relay-data` volume from them.

Not covered:

- Someone who controls the relay or the proxy can delete packets, hold back updates, take an unused invitation and see when phones connect. They cannot read or forge flights, unless they alter the invitation page and a friend opens the link in a browser instead of the app.
- Creating a space needs no account, so an attacker with many addresses can fill the relay. Existing shares keep working, new ones are refused until there is room.

## Work on it

Node.js 24 or later. `npm ci`, `npm run typecheck`, `npm test`, then `docker build -t planar-relay:test . && sh test/container.sh`.
