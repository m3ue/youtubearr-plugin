# YouTubearr Plugin

An official plugin for [M3U Editor](https://github.com/m3ue/m3u-editor) that monitors YouTube channels for active livestreams and automatically creates or removes custom channels, with zero API quota required.

Inspired by the [Dispatcharr YouTubearr plugin](https://github.com/jeff-gooch/Youtubearr).

## How it works

- Uses `yt-dlp` to check each configured channel's `/streams` tab (and its `/live` page) for active streams. M3U Editor runs it for the plugin: through the m3u-proxy while the proxy integration is on, else the `yt-dlp` bundled in the Docker image
- When a stream goes live, a custom channel is created pointing to the permanent YouTube watch URL (`youtube.com/watch?v=ID`)
- The m3u-proxy re-resolves the stream fresh on each connection via the yt-dlp backend, so there are no expiring HLS URLs to refresh
- When a stream ends (detected on the next check), the channel is deleted automatically (if `auto_cleanup` is enabled)
- Channels are tracked implicitly via the `info` JSON field, so no custom database tables are required
- With EPG generation on, a `YouTubearr` EPG source gets a programme per live stream, from midnight today for the configured number of days

## Requirements

- M3U Editor 1.0 or newer with plugins enabled
- `yt-dlp` on the m3u-proxy or in the editor's container (both official images include it)
- A **yt-dlp Stream Profile** configured in M3U Editor (used both for stream detection and proxy playback)

## Installation

Requires M3U Editor 1.0 or newer: this plugin is JavaScript (plugin API 2). Open **Plugins**, find YouTubearr in the list and choose **Install**. M3U Editor downloads the newest release built for its plugin API, checks its SHA-256 and trusts it as an official plugin; then enable it.

Updates show on the plugin's page when a newer release is out. For M3U Editor 0.14 and older, use the `v1.x` releases (PHP).

## Settings

| Setting | Default | Description |
|---|---|---|
| `monitored_channels` | - | One channel per line. Formats: `@handle`, `@handle=BaseNumber`, `@handle=BaseNumber:TitleFilter` |
| `monitored_streams` | - | One YouTube URL or bare video ID per line, checked each cycle. |
| `stream_profile_id` | - | **Required.** A yt-dlp Stream Profile. Cookies on this profile are used for both stream detection and proxy playback. |
| `target_playlist_id` | - | Standard playlist to associate created channels with. Leave empty to skip. |
| `target_custom_playlist_id` | - | Custom playlist to add created channels to. Leave empty to skip. |
| `channel_group` | `YouTube Live` | Group name assigned to created channels. |
| `stream_quality` | `best` | Quality hint passed to yt-dlp during stream detection (`best`, `1440p`, `1080p`, `720p`, `480p`). |
| `auto_cleanup` | `true` | Delete channels automatically when their livestream ends. |
| `starting_channel_number` | `2000` | First channel number assigned. Each new stream increments from here. |
| `channel_number_increment` | `1` | Amount to increment for each new sequential channel. |
| `channel_numbering_mode` | `sequential` | `sequential` (2000, 2001, ...) or `decimal` (90.1, 90.2, ...). Decimal groups streams from the same channel together when `@handle=BaseNumber` is set. |
| `channel_name_mode` | `stream_title` | `stream_title` (the stream's title) or `channel_name` ("NASA #1", "NASA #2", compacted when a stream ends). |
| `live_check_failure_threshold` | `5` | Inconclusive live checks in a row before a channel is removed (`0`: never). |
| `epg_enabled` | `false` | Write a `YouTubearr` EPG source for the managed channels. |
| `epg_days` | `3` | Days each programme spans, from midnight today. |
| `channel_logo_source` | `stream_thumbnail` | `stream_thumbnail` or `channel_avatar` (falls back to the thumbnail). |
| `schedule_enabled` | `false` | Run monitoring automatically on the cron schedule below. |
| `schedule_cron` | `*/15 * * * *` | Cron expression for automatic monitoring (default: every 15 minutes). |

### Monitored channels format

```
# Simple handle
@NASA

# With base channel number (used in decimal numbering mode)
@RyanHallYall=90

# With base number and title filter (case-insensitive regex)
@RyanHallYall=90:Storm|Weather

# Multiple channels
@NASA=92
@SpaceX=93
@NWS=94:Warning|Watch
```

## Actions

| Action | Description |
|---|---|
| `check_now` | Check all monitored channels for active livestreams. Adds new channels; optionally cleans up ended ones. |
| `add_manual` | Add a specific YouTube livestream URL (or comma/newline-separated list) as a channel immediately. |
| `cleanup` | Check all plugin-created channels and remove any whose stream has ended. |
| `reset_all` | Delete **all** channels created by this plugin for your account. |

## Cookies for authenticated streams

Some YouTube streams (members-only, age-gated content) require authentication cookies. Set the **Cookies File Path** on your yt-dlp Stream Profile once: it's used for both stream detection and proxy playback. The path is a Netscape-format `cookies.txt` on the m3u-proxy's host (or the editor's, when the proxy integration is off).

To export cookies, use a browser extension like **"Get cookies.txt LOCALLY"**.

## Automatic scheduling

Enable `schedule_enabled` and set a cron expression in `schedule_cron`. M3U Editor checks the plugin's schedule every minute and queues `check_now` when the expression is due (in the editor's timezone), unless a check is still running.

## Releasing

```bash
bash scripts/package-plugin.sh
```

Tagged releases (`v*`) are packaged and published by CI as pre-releases, with the SHA-256 alongside the zip.

## License

MIT
