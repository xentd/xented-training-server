# XENTED training server

A slither.io style practice server that the 2.0.2 iOS app, NTL and Wyrm can join. It runs as one file on [Railway](https://railway.com).

## Modes

| Mode | What it is |
|---|---|
| Battle Dome | Dome with a green ring and no bots, for playing with mates |
| The Dome | The same dome with bots |
| Arena, Duel, Swarm, Coil escape | Bot practice |
| Free farm, Movement lab | No bots |

Both domes use Battledome's measured map size, ring, speeds, growth and boost.
Start a nickname with a mode name to pick it for that game, for example `dome olly`.

## Files

- `server.js`: the game, the bots and the connections
- `page.html`: the control page
- `calm.json`, `wild.json`: trained bot settings
- `build.mjs`: puts everything into `dist/server.mjs`
- `loader.ts`: the small Railway function that receives and starts the server
- `tools/train.mjs`: bot training

## Run it on your own computer

    node build.mjs
    node dist/server.mjs

It prints the address to type into the game and the control page link.

## Settings

| Variable | Meaning |
|---|---|
| `PORT` | Port to listen on |
| `ADMIN_KEY` | Password for the control page. Keep it secret and never commit it. |
| `CODE_SHA` | Used by `loader.ts`: SHA-256 of the `dist/server.mjs` it may start |
| `MAX_PLAYERS` | Most players at once |

On Railway, push to this repo does not update the live server by itself. To update it: build, set `CODE_SHA` to the new
file's SHA-256, then `curl -X PUT --data-binary @dist/server.mjs https://your-server/`.

## Credits

Made by Xented. Thanks to Vlither (for-loop9), Wyrm (OM Rajput) and Yupa, whose open source clients documented the protocol.

## Licence

GPL-3.0
