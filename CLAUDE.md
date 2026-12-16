# CLAUDE.md

Work on `youtubearr` as a reviewable plugin artifact for M3U Editor. See `AGENTS.md`.

## Key design decisions

- No URL refresh: the permanent YouTube watch URL is stored; the proxy re-resolves it via yt-dlp on each connection.
- No custom DB table: channel tracking is implicit via the channel's `info` (`plugin`, `youtube_video_id`).
- Scheduled runs: the manifest's `schedules` entry; M3U Editor queues `check_now` as the admin who trusted the plugin.
- yt-dlp: M3U Editor's `ctx.youtube.metadata`, through the m3u-proxy while its integration is on, else the local `yt-dlp`.
