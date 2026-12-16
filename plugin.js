// YouTubearr: monitors YouTube channels and streams for livestreams, and creates and removes
// M3U Editor channels (and an XMLTV guide) as they go live and end. Zero API quota: every
// lookup is yt-dlp, which M3U Editor runs (through the m3u-proxy when its integration is on).
//
// Channels are tracked by the marker M3U Editor puts in their info (`info.plugin`), with the
// YouTube video in `info.youtube_video_id`. The watch URL is stored as is; the proxy resolves
// it with yt-dlp on each connection, so nothing needs refreshing.

const EPG_SOURCE_NAME = 'YouTubearr';

const BROWSER_HEADERS = {
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept-Language': 'en-US,en;q=0.9',
};

export function runAction(action, payload, ctx) {
    const run = new Run(ctx);
    switch (action) {
        case 'check_now':
            return run.checkNow();
        case 'add_manual':
            return run.addManual(payload ?? {});
        case 'cleanup':
            return run.cleanup();
        case 'reset_all':
            return run.resetAll();
        default:
            return ctx.failure(`Unknown action: ${action}`);
    }
}

export function runHook(hook, payload, ctx) {
    return ctx.success(`YouTubearr doesn't handle the ${hook} hook.`);
}

class Run {
    constructor(ctx) {
        this.ctx = ctx;
        this.settings = ctx.settings;
        this.avatars = new Map();
        this.epgReady = false;
    }

    // -------------------------------------------------------------------------
    // Actions
    // -------------------------------------------------------------------------

    checkNow() {
        const { ctx, settings } = this;
        const handles = parseMonitoredChannels(settings.monitored_channels ?? '');
        const direct = parseMonitoredStreams(settings.monitored_streams ?? '');
        if (handles.length === 0 && direct.length === 0) {
            return ctx.failure(
                'No channels or streams configured. Add YouTube channel handles to Monitored Channels or direct URLs to Monitored Streams.',
            );
        }

        let added = 0;
        let skipped = 0;
        let cleaned = 0;
        const errors = [];

        if (this.logoSource() === 'channel_avatar' && handles.length > 0) {
            ctx.heartbeat(5, `Pre-fetching avatars for ${handles.length} channel(s)...`);
            for (const entry of handles) {
                this.channelAvatar(entry.handle);
            }
        }

        // Handle monitoring: each channel's live streams (progress 10 to 65)
        handles.forEach((entry, index) => {
            const { handle, baseNumber, titleFilter } = entry;
            ctx.heartbeat(10 + Math.floor((index / Math.max(1, handles.length)) * 55), `Checking @${handle}...`);
            ctx.info(`Checking @${handle} for live streams...`);

            const streams = this.liveStreams(handle);
            if (streams.length === 0) {
                ctx.info(`@${handle}: no live streams found`);
                return;
            }
            ctx.info(`@${handle}: found ${streams.length} live stream(s)`);

            for (const metadata of streams) {
                if (titleFilter && !matchesFilter(titleFilter, metadata.title)) {
                    ctx.info(`@${handle}: skipping '${metadata.title}' - does not match filter '${titleFilter}'`);
                    continue;
                }
                const existing = this.trackedChannel(metadata.video_id);
                if (existing) {
                    ctx.info(`@${handle}: '${metadata.title}' already tracked as channel #${existing.channel} - updating.`);
                    this.updateChannel(existing, metadata);
                    skipped++;
                    continue;
                }
                const number = this.nextChannelNumber(handle, baseNumber);
                try {
                    this.createChannel(metadata, handle, number);
                    ctx.info(`@${handle}: added '${metadata.title}' as channel #${number}`);
                    added++;
                } catch (error) {
                    ctx.error(`@${handle}: failed to create channel for '${metadata.title}' - ${error.message}`);
                    errors.push(`@${handle}: ${error.message}`);
                }
            }
        });

        // Direct streams: each video ID or URL (progress 65 to 75)
        if (direct.length > 0) {
            ctx.heartbeat(65, `Checking ${direct.length} direct stream(s)...`);
        }
        direct.forEach((videoIdOrUrl, index) => {
            if (direct.length > 1) {
                ctx.heartbeat(65 + Math.floor((index / direct.length) * 10), `Checking direct stream ${index + 1} of ${direct.length}...`);
            }
            const videoId = this.extractVideoId(videoIdOrUrl);
            if (!videoId) {
                errors.push(`Could not extract video ID from: ${videoIdOrUrl.slice(0, 60)}`);
                return;
            }
            const existing = this.trackedChannel(videoId);
            const metadata = this.videoMetadata(videoId);
            if (existing) {
                if (metadata) {
                    this.updateChannel(existing, metadata);
                }
                skipped++;
                return;
            }
            if (!metadata || !metadata.is_live) {
                return;
            }
            const number = this.nextChannelNumber(metadata.youtube_handle, null);
            try {
                this.createChannel(metadata, metadata.youtube_handle, number);
                ctx.info(`Added '${metadata.title}' as channel #${number} (direct stream)`);
                added++;
            } catch (error) {
                ctx.error(`Failed to create channel for ${videoId}: ${error.message}`);
                errors.push(error.message);
            }
        });

        if (settings.auto_cleanup ?? true) {
            ctx.heartbeat(75, 'Cleaning up ended streams...');
            cleaned = this.cleanupEndedChannels();
        }

        if (settings.epg_enabled) {
            ctx.heartbeat(88, 'Updating EPG...');
            this.ensureEpg();
            const refreshed = this.refreshEpgWindows();
            this.writeXmltv();
            if (refreshed > 0) {
                ctx.info(`EPG: extended programme window for ${refreshed} channel(s).`);
            }
        }

        ctx.heartbeat(95, 'Finalizing...');
        const parts = [];
        if (added) parts.push(`${added} channel(s) added`);
        if (skipped) parts.push(`${skipped} already tracked`);
        if (cleaned) parts.push(`${cleaned} ended channel(s) removed`);
        if (parts.length === 0) parts.push('No changes');
        let summary = parts.join(', ');
        if (errors.length) {
            summary += `. Errors: ${errors.slice(0, 3).join('; ')}`;
        }
        return ctx.success(summary, { added, skipped, cleaned });
    }

    addManual(payload) {
        const { ctx } = this;
        const raw = String(payload.manual_url ?? '').trim();
        if (!raw) {
            return ctx.failure('No URL provided.');
        }
        const urls = raw
            .split(/[\n,]+/)
            .map((url) => url.trim())
            .filter(Boolean);
        if (urls.length === 0) {
            return ctx.failure('No valid URLs found.');
        }

        let added = 0;
        let skipped = 0;
        const errors = [];
        for (const url of urls) {
            const videoId = this.extractVideoId(url);
            if (!videoId) {
                errors.push(`Could not extract video ID from: ${url.slice(0, 60)}`);
                continue;
            }
            const existing = this.trackedChannel(videoId);
            const metadata = this.videoMetadata(videoId);
            if (existing) {
                ctx.info(`Video ${videoId} already tracked as channel #${existing.channel} - updating.`);
                if (metadata) {
                    this.updateChannel(existing, metadata);
                }
                skipped++;
                continue;
            }
            if (!metadata) {
                errors.push(`Failed to extract metadata for video ${videoId}`);
                continue;
            }
            if (!metadata.is_live) {
                errors.push(`Video ${videoId} is not currently live`);
                continue;
            }
            const number = this.nextChannelNumber(metadata.youtube_handle, null);
            try {
                this.createChannel(metadata, metadata.youtube_handle, number);
                ctx.info(`Added '${metadata.title}' as channel #${number}`);
                added++;
            } catch (error) {
                ctx.error(`Failed to create channel for ${videoId}: ${error.message}`);
                errors.push(error.message);
            }
        }

        if (added > 0 && this.settings.epg_enabled) {
            this.ensureEpg();
            this.writeXmltv();
        }

        const parts = [];
        if (added) parts.push(`${added} stream(s) added`);
        if (skipped) parts.push(`${skipped} already tracked`);
        if (errors.length) parts.push(`${errors.length} failed`);
        let summary = parts.join(', ') || 'No streams processed';
        if (errors.length && errors.length <= 3) {
            summary += `. ${errors.join('; ')}`;
        }
        return added > 0 ? ctx.success(summary) : ctx.failure(summary);
    }

    cleanup() {
        const cleaned = this.cleanupEndedChannels();
        if (this.settings.epg_enabled) {
            this.ensureEpg();
            this.writeXmltv();
        }
        return this.ctx.success(`Removed ${cleaned} ended channel(s).`, { cleaned });
    }

    resetAll() {
        const { ctx } = this;
        const channels = ctx.channels.listOwned();
        for (const channel of channels) {
            this.removeEpgChannel(channel);
        }
        ctx.channels.deleteOwned(channels.map((channel) => channel.id));
        // The guide too, with its XMLTV file
        ctx.epg.delete();
        ctx.info(`Deleted ${channels.length} channel(s) created by YouTubearr.`);
        return ctx.success(`Reset complete - deleted ${channels.length} channel(s).`, { deleted: channels.length });
    }

    // -------------------------------------------------------------------------
    // Channel lifecycle
    // -------------------------------------------------------------------------

    trackedChannel(videoId) {
        return this.ctx.channels.listOwned().find((channel) => channel.info?.youtube_video_id === videoId) ?? null;
    }

    /** The logo, and the title in stream title mode, of a stream that's still live. */
    updateChannel(channel, metadata) {
        const { ctx, settings } = this;
        let logo;
        if (this.logoSource() === 'channel_avatar') {
            logo = this.channelAvatar(metadata.youtube_handle || channel.info?.youtube_handle || '');
            // An empty avatar keeps the current logo rather than regressing to the thumbnail
            if (logo === '') {
                logo = null;
            }
        } else {
            logo = metadata.logo ?? '';
        }

        const changes = {};
        let info = { ...(channel.info ?? {}) };
        if (logo && logo !== channel.logo_internal) {
            changes.logo = logo;
        }

        // Stream titles change mid-broadcast; channel name mode keeps "Name #N", giving a
        // channel still titled from stream title mode a suffix
        if ((settings.channel_name_mode ?? 'stream_title') === 'channel_name') {
            const name = metadata.youtube_channel_name || metadata.title;
            if (!new RegExp(`^${escapeRegExp(name)} #\\d+$`).test(channel.title)) {
                changes.title = `${name} #${this.nextChannelSuffix(name)}`;
            }
        } else if (metadata.title !== channel.title) {
            changes.title = metadata.title;
        }

        // The raw stream title is the guide's programme description, whatever the name mode
        if (metadata.title !== (info.stream_title ?? '')) {
            info.stream_title = metadata.title;
            changes.info = info;
        }

        if (settings.epg_enabled) {
            this.ensureEpg();
            const title = changes.title ?? channel.title;
            const epgChannel = ctx.epg.upsertChannel({
                channel_id: metadata.video_id,
                display_name: title,
                icon: changes.logo ?? channel.logo_internal ?? '',
            });
            if (epgChannel.id && channel.epg_channel_id !== epgChannel.id) {
                changes.epg_channel_id = epgChannel.id;
                info = changes.info ?? info;
                Object.assign(info, programmeWindow(this.epgDays()));
                changes.info = info;
            }
        }

        if (Object.keys(changes).length > 0) {
            ctx.channels.updateOwned(channel.id, changes);
        }
    }

    createChannel(metadata, handle, number) {
        const { ctx, settings } = this;
        const title = this.channelTitle(metadata);
        let logo = metadata.logo ?? '';
        if (this.logoSource() === 'channel_avatar') {
            logo = this.channelAvatar(metadata.youtube_handle || stripAt(handle)) || logo;
        }

        const info = {
            youtube_video_id: metadata.video_id,
            youtube_channel_id: metadata.youtube_channel_id ?? '',
            youtube_channel_name: metadata.youtube_channel_name ?? '',
            youtube_handle: stripAt(handle),
            stream_title: metadata.title,
        };
        let epgChannelId = null;
        if (settings.epg_enabled) {
            this.ensureEpg();
            epgChannelId = ctx.epg.upsertChannel({ channel_id: metadata.video_id, display_name: title, icon: logo }).id;
            Object.assign(info, programmeWindow(this.epgDays()));
        }

        return ctx.channels.create({
            title,
            url: `https://www.youtube.com/watch?v=${metadata.video_id}`,
            channel: Math.trunc(number),
            sort: number,
            logo,
            proxy: true,
            group: settings.channel_group || 'YouTube Live',
            stream_profile_id: positive(settings.stream_profile_id),
            playlist_id: positive(settings.target_playlist_id),
            custom_playlist_id: positive(settings.target_custom_playlist_id),
            epg_channel_id: epgChannelId,
            info,
        });
    }

    cleanupEndedChannels(graceMinutes = 5) {
        const { ctx, settings } = this;
        const threshold = Math.max(0, Math.trunc(Number(settings.live_check_failure_threshold ?? 5)) || 0);
        const graceStart = Date.now() - graceMinutes * 60_000;
        const gone = [];
        const renamed = new Set();

        for (const channel of ctx.channels.listOwned()) {
            const videoId = channel.info?.youtube_video_id;
            if (!videoId) {
                continue;
            }
            // Just added, maybe earlier in this same pass
            const created = parseTimestamp(channel.created_at);
            if (created !== null && created > graceStart) {
                ctx.info(`Skipping recently added channel #${channel.channel} '${channel.title}' (grace period).`);
                continue;
            }

            const live = this.isStillLive(videoId);
            const failures = Number(channel.info?.youtube_live_check_failures ?? 0) || 0;
            if (live === null) {
                // Inconclusive: removed only after the threshold of failures in a row
                if (threshold === 0) {
                    continue;
                }
                ctx.channels.updateOwned(channel.id, { info: { ...channel.info, youtube_live_check_failures: failures + 1 } });
                ctx.info(`Live check inconclusive for video ${videoId} (failure ${failures + 1}/${threshold}).`);
                if (failures + 1 < threshold) {
                    continue;
                }
                ctx.info(`Failure threshold reached for video ${videoId} (channel #${channel.channel} '${channel.title}') - removing.`);
            } else if (live) {
                if (failures > 0) {
                    ctx.channels.updateOwned(channel.id, { info: { ...channel.info, youtube_live_check_failures: 0 } });
                }
                continue;
            } else {
                ctx.info(`Stream ended for video ${videoId} (channel #${channel.channel} '${channel.title}') - removing.`);
            }

            this.removeEpgChannel(channel);
            gone.push(channel.id);
            const name = channel.info?.youtube_channel_name;
            if (name && (settings.channel_name_mode ?? 'stream_title') === 'channel_name') {
                renamed.add(name);
            }
        }

        if (gone.length > 0) {
            ctx.channels.deleteOwned(gone);
        }
        for (const name of renamed) {
            this.renumberSiblings(name);
        }
        return gone.length;
    }

    // -------------------------------------------------------------------------
    // Channel naming and numbering
    // -------------------------------------------------------------------------

    channelTitle(metadata) {
        if ((this.settings.channel_name_mode ?? 'stream_title') !== 'channel_name') {
            return metadata.title;
        }
        const name = metadata.youtube_channel_name || metadata.title;
        return `${name} #${this.nextChannelSuffix(name)}`;
    }

    siblings(name) {
        return this.ctx.channels.listOwned().filter((channel) => channel.info?.youtube_channel_name === name);
    }

    /** The lowest `#N` the YouTube channel's streams don't use. */
    nextChannelSuffix(name) {
        const used = new Set(
            this.siblings(name)
                .map((channel) => /#(\d+)$/.exec(channel.title))
                .filter(Boolean)
                .map((match) => Number(match[1])),
        );
        let suffix = 1;
        while (used.has(suffix)) {
            suffix++;
        }
        return suffix;
    }

    /** Closes the gaps an ended stream leaves: NASA #1, NASA #3 become NASA #1, NASA #2. */
    renumberSiblings(name) {
        const { ctx } = this;
        const siblings = this.siblings(name).sort((a, b) => Number(a.channel) - Number(b.channel));
        siblings.forEach((sibling, index) => {
            const title = sibling.title.replace(/#\d+$/, `#${index + 1}`);
            if (title === sibling.title) {
                return;
            }
            ctx.channels.updateOwned(sibling.id, { title });
            if (sibling.epg_channel_id && sibling.info?.youtube_video_id) {
                ctx.epg.upsertChannel({
                    channel_id: sibling.info.youtube_video_id,
                    display_name: title,
                    icon: sibling.logo_internal ?? '',
                });
            }
        });
    }

    nextChannelNumber(handle, baseNumber) {
        const { settings } = this;
        const owned = this.ctx.channels.listOwned();
        if ((settings.channel_numbering_mode ?? 'sequential') === 'decimal' && baseNumber !== null) {
            // The handle's last stream by its sort (the channel number itself is whole)
            const sorts = owned
                .filter((channel) => channel.info?.youtube_handle === stripAt(handle))
                .map((channel) => Number(channel.sort))
                .filter((sort) => Number.isFinite(sort));
            if (sorts.length > 0) {
                const sub = Math.round((Math.max(...sorts) % 1) * 10) + 1;
                return Math.round((baseNumber + sub / 10) * 10) / 10;
            }
            return Math.round((baseNumber + 0.1) * 10) / 10;
        }
        const numbers = owned.map((channel) => Number(channel.channel)).filter((number) => Number.isFinite(number));
        if (numbers.length === 0) {
            return Math.trunc(Number(settings.starting_channel_number ?? 2000)) || 2000;
        }
        return Math.trunc(Math.max(...numbers)) + (Math.trunc(Number(settings.channel_number_increment ?? 1)) || 0);
    }

    // -------------------------------------------------------------------------
    // Logos
    // -------------------------------------------------------------------------

    logoSource() {
        return this.settings.channel_logo_source ?? 'stream_thumbnail';
    }

    /** The YouTube channel's avatar, or '' (cached for the run). */
    channelAvatar(handle) {
        handle = stripAt(handle);
        if (this.avatars.has(handle)) {
            return this.avatars.get(handle);
        }
        let avatar = '';
        if (handle) {
            try {
                const response = this.ctx.http.get(`https://www.youtube.com/@${encodeURIComponent(handle)}`, {
                    timeout: 15,
                    headers: BROWSER_HEADERS,
                });
                if (response.ok) {
                    // og:image on a channel page is its avatar, else the JSON avatar in the source
                    const meta = /<meta property="og:image"\s+content="([^"]+)"/.exec(response.body);
                    const embedded =
                        /"avatar":\{"thumbnails":\[\{"url":"(https:\/\/yt3\.(?:ggpht|googleusercontent)\.com\/[^"]+)"/.exec(
                            response.body,
                        );
                    avatar = meta?.[1] ?? embedded?.[1] ?? '';
                }
            } catch {
                // A network error doesn't stop a monitoring cycle
            }
        }
        this.avatars.set(handle, avatar);
        return avatar;
    }

    // -------------------------------------------------------------------------
    // EPG
    // -------------------------------------------------------------------------

    epgDays() {
        return Math.max(1, Math.trunc(Number(this.settings.epg_days ?? 3)) || 3);
    }

    ensureEpg() {
        if (!this.epgReady) {
            this.ctx.epg.ensure(EPG_SOURCE_NAME);
            this.epgReady = true;
        }
    }

    /** Its guide channel, unless another channel maps to it. */
    removeEpgChannel(channel) {
        if (channel.epg_channel_id) {
            this.ctx.epg.deleteChannel(channel.epg_channel_id);
        }
    }

    /** Rolls every guide channel's programme window forward to today. */
    refreshEpgWindows() {
        const window = programmeWindow(this.epgDays());
        let refreshed = 0;
        for (const channel of this.ctx.channels.listOwned()) {
            if (!channel.epg_channel_id) {
                continue;
            }
            const info = channel.info ?? {};
            if (info.epg_programme_start === window.epg_programme_start && info.epg_programme_stop === window.epg_programme_stop) {
                continue;
            }
            this.ctx.channels.updateOwned(channel.id, { info: { ...info, ...window } });
            refreshed++;
        }
        return refreshed;
    }

    /** The XMLTV file: a channel, and one programme spanning its window, per guide channel. */
    writeXmltv() {
        const channels = this.ctx.channels
            .listOwned()
            .filter((channel) => channel.epg_channel_id && channel.info?.youtube_video_id);
        const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE tv SYSTEM "xmltv.dtd">', '<tv generator-info-name="YouTubearr">'];
        for (const channel of channels) {
            lines.push(`  <channel id="${escapeXml(channel.info.youtube_video_id)}">`);
            lines.push(`    <display-name>${escapeXml(channel.title)}</display-name>`);
            if (channel.logo_internal) {
                lines.push(`    <icon src="${escapeXml(channel.logo_internal)}" />`);
            }
            lines.push('  </channel>');
        }
        let programmes = 0;
        for (const channel of channels) {
            const { youtube_video_id: videoId, epg_programme_start: start, epg_programme_stop: stop } = channel.info;
            const startTime = parseTimestamp(start);
            const stopTime = parseTimestamp(stop);
            if (startTime === null || stopTime === null) {
                continue;
            }
            lines.push(
                `  <programme start="${xmltvTime(startTime, start)}" stop="${xmltvTime(stopTime, stop)}" channel="${escapeXml(videoId)}">`,
            );
            lines.push(`    <title>${escapeXml(channel.title)}</title>`);
            lines.push(`    <desc lang="en">${escapeXml(channel.info.stream_title ?? channel.title)}</desc>`);
            lines.push('  </programme>');
            programmes++;
        }
        lines.push('</tv>');
        this.ctx.epg.writeXmltv(`${lines.join('\n')}\n`, { channels: channels.length, programmes });
    }

    // -------------------------------------------------------------------------
    // yt-dlp
    // -------------------------------------------------------------------------

    lookup(url, options = {}) {
        return this.ctx.youtube.metadata(url, {
            streamProfileId: positive(this.settings.stream_profile_id),
            ...options,
        });
    }

    /** A handle's live streams: its /streams tab, else its /live page. */
    liveStreams(handle) {
        const { ctx } = this;
        handle = stripAt(handle);
        const path = encodeURIComponent(handle);
        let streams = [];

        const tab = this.lookup(`https://www.youtube.com/@${path}/streams`, { flatPlaylist: true, timeout: 60 });
        if (tab && Array.isArray(tab.entries)) {
            ctx.info(`@${handle}: yt-dlp returned ${tab.entries.length} playlist entry/entries from /streams tab`);
            streams = tab.entries.filter(isLive).flatMap((entry) => (entry.id ? [streamMetadata(entry, handle)] : []));
        } else {
            ctx.info(`@${handle}: /streams lookup failed or returned no data - trying /live fallback`);
        }

        if (streams.length === 0) {
            // More reliable for a channel with one stream
            const live = this.lookup(`https://www.youtube.com/@${path}/live`, { timeout: 30 });
            if (live && typeof live === 'object') {
                if (isLive(live) && live.id) {
                    ctx.info(`@${handle}: detected live stream via /live URL - video ${live.id}`);
                    streams.push(streamMetadata(live, handle));
                } else {
                    ctx.info(`@${handle}: /live URL returned metadata but stream is not live (live_status=${live.live_status ?? 'null'})`);
                }
            } else {
                ctx.info(`@${handle}: /live lookup returned no data - no active stream detected`);
            }
        }
        return streams;
    }

    videoMetadata(videoId) {
        const info = this.lookup(`https://www.youtube.com/watch?v=${videoId}`, {
            format: qualityFormat(this.settings.stream_quality ?? 'best'),
            timeout: 45,
        });
        if (!info || typeof info !== 'object') {
            return null;
        }
        return {
            video_id: info.id ?? videoId,
            title: info.title ?? 'Untitled',
            youtube_channel_id: info.channel_id ?? '',
            youtube_channel_name: info.channel ?? info.uploader ?? '',
            youtube_handle: stripAt(String(info.uploader_id ?? info.channel_id ?? '')),
            logo: info.thumbnail ?? bestThumbnail(info),
            is_live: isLive(info),
        };
    }

    /** True while live, false once ended, null when yt-dlp couldn't say. */
    isStillLive(videoId) {
        const info = this.lookup(`https://www.youtube.com/watch?v=${videoId}`, { timeout: 30 });
        if (!info || typeof info !== 'object') {
            this.ctx.info(`Live check inconclusive for ${videoId}.`);
            return null;
        }
        return isLive(info);
    }

    extractVideoId(url) {
        const patterns = [
            /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/live\/)([a-zA-Z0-9_-]{11})/,
            /youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/,
        ];
        for (const pattern of patterns) {
            const match = pattern.exec(url);
            if (match) {
                return match[1];
            }
        }
        const bare = url.trim();
        if (/^[a-zA-Z0-9_-]{11}$/.test(bare)) {
            return bare;
        }
        // Another YouTube URL: ask yt-dlp for its video
        if (!/^https:\/\//.test(bare)) {
            return null;
        }
        try {
            const info = this.lookup(bare, { timeout: 30 });
            return typeof info?.id === 'string' && info.id.length === 11 ? info.id : null;
        } catch {
            return null;
        }
    }
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/** `@handle`, `@handle=BaseNumber` or `@handle=BaseNumber:TitleFilter`, one a line. */
export function parseMonitoredChannels(raw) {
    const entries = [];
    for (let line of String(raw).split('\n')) {
        line = line.trim();
        if (line === '' || line.startsWith('#')) {
            continue;
        }
        const match = /^(@[\w.-]+)(?:=(\d+)(?::(.+))?)?$/.exec(line);
        const handle = stripAt(match ? match[1] : line);
        if (handle) {
            entries.push({
                handle,
                baseNumber: match?.[2] ? Number(match[2]) : null,
                titleFilter: match?.[3] ? match[3] : null,
            });
        }
    }
    return entries;
}

/** A YouTube URL or bare video ID a line; `#` lines are comments. */
export function parseMonitoredStreams(raw) {
    return String(raw)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'));
}

function matchesFilter(filter, title) {
    try {
        return new RegExp(filter, 'i').test(title);
    } catch {
        return false;
    }
}

function isLive(entry) {
    return entry?.live_status === 'is_live' || entry?.is_live === true;
}

function streamMetadata(entry, handle) {
    return {
        video_id: entry.id,
        title: entry.title ?? 'Untitled',
        youtube_channel_id: entry.channel_id ?? '',
        youtube_channel_name: entry.channel ?? entry.uploader ?? handle,
        youtube_handle: handle,
        logo: bestThumbnail(entry),
        is_live: true,
    };
}

/** Full metadata's `thumbnail`, else the tallest of a flat entry's `thumbnails`. */
export function bestThumbnail(entry) {
    if (typeof entry.thumbnail === 'string' && entry.thumbnail !== '') {
        return entry.thumbnail;
    }
    const thumbnails = Array.isArray(entry.thumbnails) ? [...entry.thumbnails] : [];
    if (thumbnails.length === 0) {
        return '';
    }
    const size = (thumbnail) => thumbnail?.height ?? thumbnail?.width ?? 0;
    thumbnails.sort((a, b) => size(b) - size(a));
    return thumbnails[0]?.url ?? '';
}

function qualityFormat(quality) {
    const height = { '1440p': 1440, '1080p': 1080, '720p': 720, '480p': 480 }[quality];
    return height ? `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best` : 'best';
}

function stripAt(handle) {
    return String(handle ?? '').replace(/^@+/, '');
}

function positive(value) {
    const number = Math.trunc(Number(value));
    return number > 0 ? number : null;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** `htmlspecialchars(ENT_XML1 | ENT_COMPAT)`. */
export function escapeXml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

const pad = (number, width = 2) => String(Math.abs(Math.trunc(number))).padStart(width, '0');

/** An offset in minutes as `+HH:MM` (ISO 8601) or `+HHMM` (XMLTV). */
function offsetText(minutes, separator) {
    return `${minutes < 0 ? '-' : '+'}${pad(Math.abs(minutes) / 60)}${separator}${pad(Math.abs(minutes) % 60)}`;
}

/** Midnight today (local time) through midnight N days on, as ISO 8601 with the offset. */
export function programmeWindow(days, now = new Date()) {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const stop = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
    return { epg_programme_start: isoLocal(start), epg_programme_stop: isoLocal(stop) };
}

function isoLocal(date) {
    const offset = -date.getTimezoneOffset();
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(
        date.getMinutes(),
    )}:${pad(date.getSeconds())}${offsetText(offset, ':')}`;
}

/** Milliseconds since the epoch, or null; a time without a zone is UTC. */
export function parseTimestamp(value) {
    if (typeof value !== 'string' || value.trim() === '') {
        return null;
    }
    // QuickJS reads at most milliseconds
    let text = value.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
    if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
        text += 'Z';
    }
    const time = Date.parse(text);
    return Number.isNaN(time) ? null : time;
}

/** XMLTV's `YmdHis O`, in the offset the stored time carries (else UTC). */
export function xmltvTime(time, stored) {
    const zone = /([+-])(\d{2}):?(\d{2})$/.exec(String(stored ?? ''));
    const offset = zone ? (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) : 0;
    const shifted = new Date(time + offset * 60_000);
    return `${shifted.getUTCFullYear()}${pad(shifted.getUTCMonth() + 1)}${pad(shifted.getUTCDate())}${pad(
        shifted.getUTCHours(),
    )}${pad(shifted.getUTCMinutes())}${pad(shifted.getUTCSeconds())} ${offsetText(offset, '')}`;
}
