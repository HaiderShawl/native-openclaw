# Native

Chat with your OpenClaw agents from your phone.

## Set up

On the computer where OpenClaw runs:

    openclaw plugins install @haidershawl/native
    openclaw native-agents pair

Then scan the code with the Native app. The code works once and lasts 10 minutes. Needs OpenClaw 2026.11.34 or newer.

## What you can do

- Chat with your agents and share files
- Approve requests and answer questions
- Manage your chats and scheduled tasks
- Get an alert when an agent replies or needs you

## Privacy

- Messages are encrypted between your phone and OpenClaw. The server in between can't read them and doesn't store them. It only sees which devices connect, when, and how big the messages are.
- Alerts go through Expo and Apple. They include the chat's name and the start of a message only if your phone shows previews.
- Native never asks for admin access. Only connect phones you trust. You can remove one anytime in the app, under Settings.

[Source code](https://github.com/HaiderShawl/native-openclaw)
