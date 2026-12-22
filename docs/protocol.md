# Sharing protocol, version 1

One **space** per friend and per direction. Léa following Hugo is one space; Hugo following Léa is another.

## Secrets

The owner's phone draws all of them at random. Written in unpadded base64url.

| Name | Bytes | Known by | Kept by the relay |
|---|---|---|---|
| `id` | 16 | owner, reader, relay | as is |
| owner token | 32 | owner | SHA-256 |
| invitation | 32 | whoever has the link | SHA-256 |
| key | 32 | owner, reader | **never seen** |
| reader token | 32 | reader (drawn by their phone) | SHA-256 |

Invitation link: `https://RELAY/i#1.ID.INVITATION.KEY`

Everything is after the `#`: browsers do not send that part, so opening the link tells nothing to the relay or to the proxy.
The app then sends the invitation and the tokens in its requests. The relay, and a proxy that ends TLS such as Cloudflare, could therefore use them to join, delete or disturb a space. They never get the key, so they cannot read or forge a flight.
Anyone who sees the link **before the friend uses it** can take their place. Afterwards it opens nothing.

## Requests

`Authorization: Bearer TOKEN` everywhere except on `claim`. No query string is ever accepted.

| Request | Who | Effect |
|---|---|---|
| `PUT /v1/spaces/ID` `{"invite": SHA256}` | owner | opens a space; `201`, or `200` when repeated |
| `PUT /v1/spaces/ID` `{"reader": SHA256}` | owner | puts back a space the relay lost, for a friend who had already joined |
| `POST /v1/spaces/ID/claim` `{"invite": INVITATION, "reader": SHA256}` | friend | joins. Works once; repeating it with the same reader token is harmless |
| `GET /v1/spaces/ID` | both | revisions of the two packets; the owner also gets `reader`, `joinedOn`, `inviteExpiresAt` |
| `PUT /v1/spaces/ID/packets/SLOT` | owner | replaces a packet. Header `Relay-Revision`: a whole number above the current one. Sending the same packet again under the same number is harmless |
| `GET /v1/spaces/ID/packets/SLOT` | friend | the packet, with `Relay-Revision` and `ETag`; `If-None-Match` gives `304` |
| `DELETE /v1/spaces/ID` | both | ends it: packets are erased at once |

`SLOT` is `history` (512 KiB at most) or `upcoming` (64 KiB at most).

| Answer | Meaning |
|---|---|
| `404 not_found` | unknown space or wrong secret; the relay does not say which |
| `404 empty` | nothing was uploaded in this slot yet |
| `409 invite_used` | somebody else used the link. If it was not the friend, the owner must end the space |
| `409 stale_revision` | `revision` is the current one |
| `410 gone` | ended; `closedBy` is `owner`, `reader` or `expired` |
| `429 slow_down`, `503 busy` | try again after `Retry-After` seconds |
| `507 relay_full` | the relay has no room left |

## Packets

`nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)`, with a new random nonce each time.

- Additional data, in UTF-8: `planar-relay/1|ID|SLOT|REVISION`. A packet moved to another place, or an old one served again under a new number, does not open.
- Plaintext: length of the JSON (4 bytes, big-endian), JSON in UTF-8, zeros up to a multiple of 8,192 bytes (`history`) or 1,024 bytes (`upcoming`). The size says little about the number of flights.

`test/client.ts` does all of this in a few lines. In the app, `expo-crypto` provides AES-256-GCM with additional data, and `expo-secure-store` keeps the tokens and keys.

## What the apps must do

1. **Share only** flight number, date, airports, times, status and time of the last update. Never a name, seat, booking reference, position or recorded track. A flight can be kept private.
2. **Join only after a tap** on "Follow", never by just opening the link.
3. **Refuse a revision lower** than the last one read.
4. **Erase the friend's flights** from the phone as soon as the relay answers `410`, or after 30 days without an authenticated answer.
   A friend who is offline keeps what they had until then, and nobody can take back a screenshot.
5. **Ending a friendship** ends both directions: `DELETE` on the space given and on the space followed. Offline, the request is kept and repeated until it succeeds.
6. **Never copy a friend's flights** to a Planar instance, a backup, an export, the logbook or the statistics. To show a fresher status, ask the usual status provider or the instance for that flight number and date, without registering a watch or saving the flight there.
7. **The owner's tokens** may be saved on the owner's own instance, so that a lost phone does not make access impossible to end.
