# Sorcery friends

The small online service behind friends and messages in Sorcery Client. It runs on Cloudflare's free plan.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Daggors/sorcery-client/tree/main/friends)

Players don't need this page. It's only for whoever runs the service.

## What it keeps

- Minecraft names and player IDs of people who turned friends on, who is friends with whom, requests, blocks and groups
- Messages, for 30 days, and at most the newest 500 of every chat
- Nobody's password or Minecraft sign-in. Players prove who they are through Mojang, the way they do on any Minecraft server

Messages are encrypted on their way, but not end to end: whoever runs the service could read them. Players see that before they turn friends on.

Everybody can delete all of their data in Sorcery, under Friends, settings, "Delete my friends data".
