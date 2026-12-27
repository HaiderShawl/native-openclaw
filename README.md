# Native for OpenClaw

Chat with your OpenClaw agents from your phone. This is the source of the add-on and of the mailbox it uses.

Get the app for iPhone: [testflight.apple.com/join/eEfVgmgx](https://testflight.apple.com/join/eEfVgmgx)

On the computer where OpenClaw runs:

    openclaw plugins install @haidershawl/native
    openclaw native-agents pair

The second one shows a code to scan in the app. It works once and lasts 10 minutes. Needs OpenClaw 2026.11.34 or newer.

## What it can do

A connected phone can read your chats, send messages, stop jobs, manage chats and scheduled tasks, and answer approvals and questions. It can also see what your agents use and cost. The add-on asks OpenClaw for four permissions: read, write, approvals and questions. It never asks for admin access.

To see which phones are connected: `openclaw native-agents status`.

## What others can see

- Messages are locked on one end and unlocked on the other, using keys made when you scan the code. The mailbox passes them on and stores none of them. It can see which devices talk, when, and how big the messages are.
- If you turn alerts on, they go through Expo and Apple. A chat's name and the start of a message are included only if your phone shows previews.
- Lock Screen progress goes through the mailbox and Apple, locked with a key that only your phone and your computer have.

## What's in here

- `addon/`: the OpenClaw add-on
- `connector/`: talks to OpenClaw and carries out what a phone asks
- `shared/`: locking, pairing and connecting
- `relay/`: the mailbox, which runs on Cloudflare. `local.mjs` runs it on your own computer. Lock Screen progress needs a key from Apple there (the `APNS_` settings), and stays off without one

## Build and test

    npm install
    npm test

`npm run build -w addon` makes `addon/dist/index.js`, the file that gets installed.

To use your own mailbox, put your computer's mailbox ID in `ALLOWED_ROOMS` in `relay/wrangler.jsonc`, deploy `relay/` to Cloudflare, then run:

    openclaw config set plugins.entries.native-agents.config.relayUrl <address>

## License

No license has been chosen yet, so all rights are reserved. You're welcome to read the code.
