# Native

Chat with your OpenClaw agents from your phone.

![Native on iPhone: your chats, an approval, an email ready to send, and agents with their scheduled tasks](./screenshots/screens.png)

## Set up

1. On your iPhone, get the Native app: [testflight.apple.com/join/eEfVgmgx](https://testflight.apple.com/join/eEfVgmgx)
2. On the computer where OpenClaw runs:

       openclaw plugins install @haidershawl/native
       openclaw native-agents pair

3. Scan the code with the app. The code works once and lasts 10 minutes.

Needs OpenClaw 2026.11.34 or newer. No OpenClaw yet? Tap "Try the demo" in the app.

## What you can do

- Chat with your agents and share files
- Approve requests and answer questions
- Manage your chats and scheduled tasks
- Get an alert when an agent replies or needs you
- Follow progress on your Lock Screen, and approve, answer or stop from there
- See what your agents use and cost

## Privacy

- Messages are encrypted between your phone and OpenClaw. The server in between can't read them and doesn't store them. It only sees which devices connect, when, and how big the messages are.
- Alerts go through Expo and Apple. They include the chat's name and the start of a message only if your phone shows previews.
- Lock Screen progress goes through Apple too, but encrypted, so Apple can't read it.
- Native never asks for admin access. Only connect phones you trust. You can remove one anytime in the app, under Settings.

[Source code](https://github.com/HaiderShawl/native-openclaw)
