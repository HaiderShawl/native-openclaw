# Native for OpenClaw

Connects your OpenClaw to Native, a phone app for chatting with your AI agents.

**The phone app isn't publicly available yet.** This add-on does nothing useful without it.

## Set up

Where OpenClaw runs:

    openclaw plugins install @haidershawl/native
    openclaw native-agents pair

The second command shows a code to scan in the app. It works once and lasts 10 minutes. Needs OpenClaw 2026.11.34 or newer.

## What a connected phone can do

Read your chats, send messages, stop jobs, manage chats and scheduled tasks, and answer approvals and questions. Only connect phones you trust.

- `openclaw native-agents status` lists the connected phones.
- You can remove a phone in the app, under Settings.

## What it uses

- **OpenClaw permissions:** read, write, approvals and questions. Never admin.
- **A mailbox server:** messages between your phone and OpenClaw pass through it, locked with keys made when you scan the code. It can't read them and doesn't store them. It can see which devices talk, when, and how big the messages are. You can run your own.
- **Alerts, if you turn them on:** these go through Expo and Apple. A chat's name and the start of a message are included only if your phone shows previews.

Source code: https://github.com/HaiderShawl/native-openclaw
