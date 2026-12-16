# AGENTS.md

This repository builds the `youtubearr` plugin for M3U Editor (plugin API 2, M3U Editor 1.0 and newer).

## Guardrails

- Keep `plugin.json` and `plugin.js` as the runtime source of truth. `plugin.js` exports `runAction` and `runHook`, and reaches M3U Editor only through `ctx`.
- Keep runtime files reviewable and minimal.
- Do not widen manifest permissions without updating the README and release notes.
- Package only runtime files for release artifacts (`bash scripts/package-plugin.sh`); validate with `node scripts/validate-plugin.mjs youtubearr` (Node 22).
- The plugin uses no custom database tables: M3U Editor marks the channels it creates (`info.plugin`) and its EPG source, and `ctx.channels.*Owned` and `ctx.epg` only reach those.

## Security

- GitHub CI is a quality signal, not a trust boundary.
- M3U Editor checks the release's SHA-256, trusts the plugin's file hashes and refuses permissions the manifest doesn't declare.
- yt-dlp runs in M3U Editor (`ctx.youtube.metadata`, the `yt_dlp` permission), never in the plugin: YouTube URLs only, with the Stream Profile's cookies file path. The plugin never reads or writes cookies.
- `network_egress` is only for the channel avatar lookup (a YouTube channel page).
