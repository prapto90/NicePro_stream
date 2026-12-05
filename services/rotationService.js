const Rotation = require('../models/Rotation');
const Stream = require('../models/Stream');
const User = require('../models/User');
const streamingService = require('./streamingService');
const { google } = require('googleapis');
const { decrypt } = require('../utils/encryption');
const path = require('path');
const fs = require('fs');
const { syncBroadcastMonetization } = require('./youtubeService');
const { generateYouTubeThumbnail } = require('../utils/videoProcessor');

function getRedirectUri(user) {
  if (user && user.youtube_redirect_uri) {
    return user.youtube_redirect_uri;
  }
  const port = process.env.PORT || 7575;
  return `http://localhost:${port}/auth/youtube/callback`;
}

let checkIntervalId = null;
const activeRotationStreams = new Map();
const failedRotationStarts = new Map();
const loggedAlreadyRunning = new Set();
const loggedScheduleInfo = new Set();

const YOUTUBE_BIND_RETRY_DELAYS_MS = [0, 3000, 8000, 15000];
// The replay video can take a few seconds to become writable after the
// broadcast transitions to `complete`.  Do not make the scheduler wait for
// this, but keep trying the *same* archive video in the background.
const REPLAY_UNLIST_RETRY_DELAYS_MS = [15000, 60000, 180000];
const REPLAY_PLAYLIST_RETRY_DELAYS_MS = [15000, 60000, 180000];

function isTemporaryYouTubeError(error) {
  const status = Number(error?.code || error?.response?.status);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(error?.code);
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function describeYouTubeError(error) {
  const status = error?.code || error?.response?.status;
  const reason = error?.response?.data?.error?.errors?.[0]?.reason;
  return [status, reason, error?.message].filter(Boolean).join(' · ') || 'Unknown YouTube API error';
}

function canRetryReplayPrivacyUpdate(error) {
  const status = Number(error?.code || error?.response?.status);
  const reason = error?.response?.data?.error?.errors?.[0]?.reason;
  return [404, 408, 429, 500, 502, 503, 504].includes(status) ||
    ['videoNotFound', 'backendError', 'internalError', 'rateLimitExceeded'].includes(reason);
}

// A live broadcast ID is also the ID of its completed replay video.  The
// actual visibility shown on YouTube is a property of `videos`, not merely
// the liveBroadcast resource.  Updating videos.status is therefore the
// authoritative step for an archive/replay.
async function makeReplayUnlisted(youtube, broadcastId, attempt = 0) {
  try {
    await youtube.videos.update({
      part: ['status'],
      requestBody: {
        id: broadcastId,
        status: { privacyStatus: 'unlisted' }
      }
    });

    const verification = await youtube.videos.list({
      part: ['status'],
      id: [broadcastId]
    });
    const actualPrivacy = verification.data.items?.[0]?.status?.privacyStatus;
    if (actualPrivacy !== 'unlisted') {
      throw new Error(`YouTube returned replay privacy "${actualPrivacy || 'unknown'}" after update`);
    }
    console.log(`[RotationService] Changed completed replay ${broadcastId} to Unlisted`);
    return true;
  } catch (error) {
    const details = describeYouTubeError(error);
    const retryDelay = REPLAY_UNLIST_RETRY_DELAYS_MS[attempt];
    if (retryDelay !== undefined && canRetryReplayPrivacyUpdate(error)) {
      console.warn(`[RotationService] Replay ${broadcastId} is not ready to become Unlisted (${details}). Retrying in ${Math.round(retryDelay / 1000)}s.`);
      const retryTimer = setTimeout(() => {
        makeReplayUnlisted(youtube, broadcastId, attempt + 1).catch(() => {});
      }, retryDelay);
      retryTimer.unref?.();
      return false;
    }
    console.error(`[RotationService] Failed to change replay ${broadcastId} to Unlisted: ${details}`);
    return false;
  }
}

// A live broadcast has a video ID as soon as it is created. Add that video to
// the selected playlist as soon as FFmpeg is genuinely live, so it is visible
// in YouTube Studio during the live instead of only after it becomes a replay.
async function addBroadcastToRotationPlaylist(youtube, rotation, broadcastId, attempt = 0) {
  if (!rotation.youtube_playlist_id || !rotation.id) return false;

  const NewRotation = require('../models/NewRotation');
  const existing = await NewRotation.playlistEntryExists(rotation.id, broadcastId);
  if (existing) return true;

  try {
    await youtube.playlistItems.insert({
      part: ['snippet'],
      requestBody: {
        snippet: {
          playlistId: rotation.youtube_playlist_id,
          resourceId: { kind: 'youtube#video', videoId: broadcastId }
        }
      }
    });
    await NewRotation.markPlaylistEntry(rotation.id, broadcastId, rotation.youtube_playlist_id);
    console.log(`[RotationService] Added live ${broadcastId} to YouTube playlist ${rotation.youtube_playlist_id}`);
    return true;
  } catch (error) {
    const details = describeYouTubeError(error);
    const retryDelay = REPLAY_PLAYLIST_RETRY_DELAYS_MS[attempt];
    if (retryDelay !== undefined && canRetryReplayPrivacyUpdate(error)) {
      console.warn(`[RotationService] Could not add live ${broadcastId} to YouTube playlist yet (${details}). Retrying in ${Math.round(retryDelay / 1000)}s.`);
      const retryTimer = setTimeout(() => {
        addBroadcastToRotationPlaylist(youtube, rotation, broadcastId, attempt + 1).catch(() => {});
      }, retryDelay);
      retryTimer.unref?.();
      return false;
    }
    console.error(`[RotationService] Failed to add live ${broadcastId} to YouTube playlist ${rotation.youtube_playlist_id}: ${details}`);
    return false;
  }
}

// liveBroadcasts.bind is safe to retry: it only joins the same two YouTube
// resources and never creates another broadcast or another RTMP stream.
async function bindYouTubeBroadcastWithRetry(youtube, broadcastId, liveStreamId) {
  let lastError = null;
  for (let attempt = 0; attempt < YOUTUBE_BIND_RETRY_DELAYS_MS.length; attempt++) {
    const delay = YOUTUBE_BIND_RETRY_DELAYS_MS[attempt];
    if (delay) await wait(delay);
    try {
      await youtube.liveBroadcasts.bind({
        part: ['id', 'contentDetails'],
        id: broadcastId,
        streamId: liveStreamId
      });
      if (attempt) console.log(`[RotationService] YouTube bind recovered on attempt ${attempt + 1} for broadcast ${broadcastId}`);
      return;
    } catch (error) {
      lastError = error;
      if (!isTemporaryYouTubeError(error) || attempt === YOUTUBE_BIND_RETRY_DELAYS_MS.length - 1) throw error;
      const nextDelay = YOUTUBE_BIND_RETRY_DELAYS_MS[attempt + 1];
      console.warn(`[RotationService] YouTube bind temporarily unavailable for broadcast ${broadcastId} (attempt ${attempt + 1}/${YOUTUBE_BIND_RETRY_DELAYS_MS.length}). Retrying in ${Math.round(nextDelay / 1000)}s.`);
    }
  }
  throw lastError;
}

async function cleanupUnboundYouTubeResources(youtube, broadcastId, liveStreamId) {
  // Neither resource has been sent to FFmpeg yet. Removing them prevents
  // failed retries from accumulating scheduled/empty lives in YouTube Studio.
  await Promise.allSettled([
    youtube.liveBroadcasts.delete({ id: broadcastId }),
    youtube.liveStreams.delete({ id: liveStreamId })
  ]);
  console.warn(`[RotationService] Removed unbound YouTube resources after failed bind for broadcast ${broadcastId}`);
}

function formatLocalDateTime(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}T${h}:${min}:${s}`;
}

function parseLocalDateTime(dateStr) {
  if (!dateStr) return null;
  const str = dateStr.replace('Z', '').split('.')[0];
  const [datePart, timePart] = str.split('T');
  const [year, month, day] = datePart.split('-').map(Number);
  const [hours, minutes, seconds] = (timePart || '00:00:00').split(':').map(Number);
  return new Date(year, month - 1, day, hours, minutes, seconds || 0);
}

function getNextSchedule(rotation, baseDate = null) {
  const originalStart = parseLocalDateTime(rotation.start_time);
  const originalEnd = parseLocalDateTime(rotation.end_time);
  
  const startHours = originalStart.getHours();
  const startMinutes = originalStart.getMinutes();
  const endHours = originalEnd.getHours();
  const endMinutes = originalEnd.getMinutes();
  
  const now = new Date();
  
  let nextStart = new Date(originalStart);
  let nextEnd = new Date(originalEnd);
  
  let daysToAdd = 1;
  switch (rotation.repeat_mode) {
    case 'daily':
      daysToAdd = 1;
      break;
    case 'weekly':
      daysToAdd = 7;
      break;
    case 'monthly':
      nextStart.setMonth(nextStart.getMonth() + 1);
      nextEnd.setMonth(nextEnd.getMonth() + 1);
      while (nextStart <= now) {
        nextStart.setMonth(nextStart.getMonth() + 1);
        nextEnd.setMonth(nextEnd.getMonth() + 1);
      }
      return { start: nextStart, end: nextEnd };
    default:
      daysToAdd = 1;
  }
  
  nextStart.setDate(nextStart.getDate() + daysToAdd);
  nextEnd.setDate(nextEnd.getDate() + daysToAdd);
  
  while (nextStart <= now) {
    nextStart.setDate(nextStart.getDate() + daysToAdd);
    nextEnd.setDate(nextEnd.getDate() + daysToAdd);
  }
  
  return { start: nextStart, end: nextEnd };
}

function init() {
  console.log('[RotationService] Initializing rotation service...');
  checkIntervalId = setInterval(checkRotations, 60 * 1000);
  checkRotations();
}

async function moveRotationToNextScheduledItem(rotation, items, currentIndex, reason) {
  const nextIndex = currentIndex + 1;

  if (nextIndex >= items.length) {
    if (rotation.repeat_mode && rotation.repeat_mode !== 'none') {
      const nextSchedule = getNextSchedule(rotation);

      await Rotation.update(rotation.id, {
        current_index: 0,
        start_time: formatLocalDateTime(nextSchedule.start),
        end_time: formatLocalDateTime(nextSchedule.end)
      });
      console.log(`[RotationService] ${reason} Rotation ${rotation.name} diulang dari item pertama pada ${formatLocalDateTime(nextSchedule.start)}`);
    } else {
      await Rotation.update(rotation.id, { status: 'completed' });
      console.log(`[RotationService] ${reason} Rotation ${rotation.name} selesai`);
    }

    return;
  }

  const nextSchedule = getNextSchedule(rotation);

  await Rotation.update(rotation.id, {
    current_index: nextIndex,
    start_time: formatLocalDateTime(nextSchedule.start),
    end_time: formatLocalDateTime(nextSchedule.end)
  });
  console.log(`[RotationService] ${reason} Lanjut ke item ${nextIndex + 1}/${items.length} pada ${formatLocalDateTime(nextSchedule.start)}`);
}

async function checkRotations() {
  try {
    const activeRotations = await Rotation.findActiveRotations();
    const now = new Date();

    for (const rotation of activeRotations) {
      if (!rotation.start_time || !rotation.end_time) continue;

      const items = await Rotation.getItemsByRotationId(rotation.id);
      if (items.length === 0) continue;

      const currentIndex = rotation.current_index || 0;
      
      if (currentIndex >= items.length) {
        console.log(`[RotationService] All items completed for rotation ${rotation.name}`);
        
        for (const item of items) {
          const streamKey = `${rotation.id}_${item.id}`;
          if (activeRotationStreams.has(streamKey)) {
            await stopRotationStream(rotation, item);
            activeRotationStreams.delete(streamKey);
            loggedAlreadyRunning.delete(streamKey);
          }
          failedRotationStarts.delete(streamKey);
        }

        if (rotation.repeat_mode && rotation.repeat_mode !== 'none') {
          const nextSchedule = getNextSchedule(rotation);
          
          await Rotation.update(rotation.id, { 
            current_index: 0,
            start_time: formatLocalDateTime(nextSchedule.start),
            end_time: formatLocalDateTime(nextSchedule.end)
          });
          console.log(`[RotationService] Rotation ${rotation.name} rescheduled for ${formatLocalDateTime(nextSchedule.start)}`);
        } else {
          await Rotation.update(rotation.id, { status: 'completed' });
          console.log(`[RotationService] Rotation ${rotation.name} completed`);
        }
        continue;
      }

      const scheduledStart = parseLocalDateTime(rotation.start_time);
      const scheduledEnd = parseLocalDateTime(rotation.end_time);

      if (now < scheduledStart) {
        if (!loggedScheduleInfo.has(`notstarted_${rotation.id}`)) {
          console.log(`[RotationService] Rotation ${rotation.name} not yet started (starts at ${scheduledStart.toLocaleString()})`);
          loggedScheduleInfo.add(`notstarted_${rotation.id}`);
        }
        continue;
      }

      loggedScheduleInfo.delete(`notstarted_${rotation.id}`);

      if (now >= scheduledEnd) {
        console.log(`[RotationService] Rotation ${rotation.name} time window has ended`);
        
        const currentItem = items[currentIndex];
        if (currentItem) {
          const streamKey = `${rotation.id}_${currentItem.id}`;
          // Also stop a stream recovered after an application restart, when
          // the in-memory map has not been rebuilt yet.
          await stopRotationStream(rotation, currentItem);
          activeRotationStreams.delete(streamKey);
          loggedAlreadyRunning.delete(streamKey);
          failedRotationStarts.delete(streamKey);
        }

        const nextIndex = currentIndex + 1;
        
        if (nextIndex >= items.length) {
          await moveRotationToNextScheduledItem(
            rotation,
            items,
            currentIndex,
            'Semua item di slot hari ini selesai.'
          );
        } else {
          await moveRotationToNextScheduledItem(
            rotation,
            items,
            currentIndex,
            'Slot hari ini berakhir.'
          );
        }
        continue;
      }

      const currentItem = items[currentIndex];
      if (!currentItem) continue;

      const streamKey = `${rotation.id}_${currentItem.id}`;
      const windowKey = `${rotation.start_time}|${rotation.end_time}|${currentIndex}`;

      if (failedRotationStarts.get(streamKey) === windowKey) {
        continue;
      }

      if (!activeRotationStreams.has(streamKey)) {
        console.log(`[RotationService] Starting rotation item ${currentIndex + 1}/${items.length}: ${currentItem.title}`);
        const result = await startRotationStream(rotation, currentItem);
        if (result.success) {
          failedRotationStarts.delete(streamKey);
          activeRotationStreams.set(streamKey, { 
            rotationId: rotation.id, 
            itemId: currentItem.id,
            streamId: result.streamId 
          });
        } else if (result.code === 'UNSUPPORTED_COPY_MODE_MEDIA') {
          failedRotationStarts.delete(streamKey);
          await moveRotationToNextScheduledItem(
            rotation,
            items,
            currentIndex,
            `Item "${currentItem.title}" di-skip karena media tidak kompatibel dengan copy mode YouTube.`
          );
        } else {
          failedRotationStarts.set(streamKey, windowKey);
          console.error(`[RotationService] Failed to start item ${currentIndex + 1}/${items.length}: ${result.error}`);
        }
        loggedAlreadyRunning.delete(streamKey);
      } else {
        if (!loggedAlreadyRunning.has(streamKey)) {
          console.log(`[RotationService] Rotation item ${currentIndex + 1}/${items.length} already running: ${currentItem.title}`);
          loggedAlreadyRunning.add(streamKey);
        }
      }
    }
  } catch (error) {
    console.error('[RotationService] Error checking rotations:', error);
  }
}

async function startRotationStream(rotation, item) {
  try {
    let actualVideoId = item.video_id;
    if (item.video_id && item.video_id.startsWith('playlist:')) {
      actualVideoId = item.video_id.substring(9);
    }

    // After an application restart the in-memory rotation map is empty, but
    // the managed FFmpeg encoder may still be live. Reuse that stream instead
    // of creating a second YouTube broadcast/encoder for the same item.
    const liveStreams = await Stream.findAll(rotation.user_id, 'live');
    const existingStream = liveStreams.find(candidate =>
      candidate.video_id === actualVideoId &&
      candidate.title === item.title &&
      (!rotation.youtube_channel_id || candidate.youtube_channel_id === rotation.youtube_channel_id) &&
      streamingService.isStreamActive(candidate.id)
    );
    if (existingStream) {
      console.log(`[RotationService] Reusing recovered live stream ${existingStream.id} for rotation ${rotation.id}`);
      return { success: true, streamId: existingStream.id, recovered: true };
    }

    await streamingService.validateCopyModeCompatibilityForInput({
      videoId: actualVideoId,
      useAdvancedSettings: false,
      isYouTubeApi: true
    });

    const user = await User.findById(rotation.user_id);
    if (!user) {
      console.error('[RotationService] User not found');
      return { success: false, error: 'User not found' };
    }

    const YoutubeChannel = require('../models/YoutubeChannel');
    let selectedChannel = null;
    
    if (rotation.youtube_channel_id) {
      selectedChannel = await YoutubeChannel.findById(rotation.youtube_channel_id);
      if (!selectedChannel || selectedChannel.user_id !== rotation.user_id || !selectedChannel.access_token || !selectedChannel.refresh_token) {
        const error = `Configured YouTube channel ${rotation.youtube_channel_id} is no longer connected. Rotation was not started on another channel.`;
        console.error(`[RotationService] ${error}`);
        return { success: false, error, code: 'CHANNEL_NOT_AVAILABLE' };
      }
    } else {
      selectedChannel = await YoutubeChannel.findDefault(rotation.user_id);
      if (!selectedChannel) {
        const channels = await YoutubeChannel.findAll(rotation.user_id);
        selectedChannel = channels[0];
      }
    }

    if (!selectedChannel || !selectedChannel.access_token) {
      console.error('[RotationService] YouTube not connected');
      return { success: false, error: 'YouTube not connected' };
    }

    const oauth2Client = new google.auth.OAuth2(
      user.youtube_client_id,
      decrypt(user.youtube_client_secret),
      getRedirectUri(user)
    );

    oauth2Client.setCredentials({
      access_token: decrypt(selectedChannel.access_token),
      refresh_token: decrypt(selectedChannel.refresh_token)
    });

    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    const scheduledStartTime = new Date().toISOString();

    const broadcastResponse = await youtube.liveBroadcasts.insert({
      part: ['snippet', 'status', 'contentDetails'],
      requestBody: {
        snippet: {
          title: item.title,
          description: item.description || '',
          scheduledStartTime: scheduledStartTime
        },
        status: {
          privacyStatus: item.privacy || 'unlisted',
          selfDeclaredMadeForKids: false
        },
        contentDetails: {
          enableAutoStart: true,
          enableAutoStop: true,
          latencyPreference: 'normal'
        }
      }
    });

    const broadcast = broadcastResponse.data;

    let monetizationEnabled = item.youtube_monetization === true || item.youtube_monetization === 1;
    if (monetizationEnabled) {
      try {
        await syncBroadcastMonetization(youtube, broadcast.id, true);
      } catch (monetizationError) {
        monetizationEnabled = false;
        console.warn(`[RotationService] Failed to enable monetization for broadcast ${broadcast.id}. Continuing without monetization. Error: ${monetizationError.message}`);
      }
    }

    const streamResponse = await youtube.liveStreams.insert({
      part: ['snippet', 'cdn'],
      requestBody: {
        snippet: {
          title: `Stream for ${item.title}`
        },
        cdn: {
          frameRate: '30fps',
          ingestionType: 'rtmp',
          resolution: '720p'
        }
      }
    });

    const liveStream = streamResponse.data;

    try {
      await bindYouTubeBroadcastWithRetry(youtube, broadcast.id, liveStream.id);
    } catch (bindError) {
      await cleanupUnboundYouTubeResources(youtube, broadcast.id, liveStream.id);
      throw bindError;
    }

    const rtmpUrl = liveStream.cdn.ingestionInfo.ingestionAddress;
    const streamKey = liveStream.cdn.ingestionInfo.streamName;

    const thumbnailToUpload = item.original_thumbnail_path || item.thumbnail_path;
    if (thumbnailToUpload) {
      let normalizedThumbnailPath = null;
      try {
        // New Rotations selects an image directly from Gallery (a /uploads/... path),
        // while the legacy form stores only a filename. Support both safely.
        const publicRoot = path.join(__dirname, '..', 'public');
        const normalizedPath = String(thumbnailToUpload).replace(/\\/g, '/');
        const thumbnailPath = normalizedPath.startsWith('/uploads/')
          ? path.join(publicRoot, normalizedPath.substring(1))
          : path.join(publicRoot, 'uploads', 'thumbnails', path.basename(normalizedPath));
        if (fs.existsSync(thumbnailPath)) {
          const normalizedFilename = `youtube-${broadcast.id}-${Date.now()}.jpg`;
          normalizedThumbnailPath = await generateYouTubeThumbnail(thumbnailPath, normalizedFilename);
          await youtube.thumbnails.set({
            videoId: broadcast.id,
            media: {
              mimeType: 'image/jpeg',
              body: fs.createReadStream(normalizedThumbnailPath)
            }
          });
          console.log(`[RotationService] Uploaded thumbnail for broadcast ${broadcast.id}: ${path.basename(thumbnailPath)}`);
        } else {
          console.warn(`[RotationService] Thumbnail file not found: ${thumbnailPath}`);
        }
      } catch (thumbError) {
        console.error('[RotationService] Error setting thumbnail:', thumbError.message);
      } finally {
        if (normalizedThumbnailPath && fs.existsSync(normalizedThumbnailPath)) {
          fs.unlink(normalizedThumbnailPath, () => {});
        }
      }
    }

    const tags = item.tags ? item.tags.split(',').map(t => t.trim()).filter(t => t) : [];
    if (tags.length > 0 || item.category) {
      try {
        await youtube.videos.update({
          part: ['snippet'],
          requestBody: {
            id: broadcast.id,
            snippet: {
              title: item.title,
              description: item.description || '',
              categoryId: item.category || '22',
              tags: tags
            }
          }
        });
      } catch (updateError) {
        console.error('[RotationService] Error updating video metadata:', updateError.message);
      }
    }

    const stream = await Stream.create({
      title: item.title,
      video_id: actualVideoId,
      rtmp_url: rtmpUrl,
      stream_key: streamKey,
      platform: 'YouTube',
      platform_icon: 'brand-youtube',
      loop_video: true,
      use_advanced_settings: false,
      status: 'scheduled',
      user_id: rotation.user_id,
      youtube_broadcast_id: broadcast.id,
      youtube_stream_id: liveStream.id,
      youtube_description: item.description,
      youtube_privacy: item.privacy,
      youtube_category: item.category,
      youtube_tags: item.tags,
      youtube_monetization: monetizationEnabled,
      youtube_channel_id: selectedChannel.id,
      is_youtube_api: true,
      schedule_time: rotation.start_time,
      end_time: rotation.end_time
    });

    const startResult = await streamingService.startStream(stream.id);
    if (!startResult.success) {
      return {
        success: false,
        error: startResult.error,
        code: startResult.code || null
      };
    }

    // Do not add a scheduled/failed broadcast to the playlist. At this point
    // FFmpeg has started successfully, so the item represents the live that
    // viewers see in YouTube Studio.
    await addBroadcastToRotationPlaylist(youtube, rotation, broadcast.id);

    return { success: true, streamId: stream.id, broadcastId: broadcast.id };
  } catch (error) {
    console.error('[RotationService] Error starting rotation stream:', error);
    return { success: false, error: error.message, code: error.code || null };
  }
}

async function stopRotationStream(rotation, item) {
  try {
    const user = await User.findById(rotation.user_id);
    if (!user) return { success: false, error: 'User not found' };

    let actualVideoId = item.video_id;
    if (item.video_id && item.video_id.startsWith('playlist:')) {
      actualVideoId = item.video_id.substring(9);
    }

    const streams = await Stream.findAll(rotation.user_id);
    const rotationStream = streams.find(s => 
      s.video_id === actualVideoId && 
      s.title === item.title && 
      s.status === 'live'
    );

    if (rotationStream) {
      await streamingService.stopStream(rotationStream.id);

      if (rotationStream.youtube_broadcast_id) {
        try {
          const YoutubeChannel = require('../models/YoutubeChannel');
          let selectedChannel = null;
          
          if (rotationStream.youtube_channel_id) {
            selectedChannel = await YoutubeChannel.findById(rotationStream.youtube_channel_id);
            if (!selectedChannel || selectedChannel.user_id !== user.id) {
              console.error(`[RotationService] Cannot complete broadcast ${rotationStream.youtube_broadcast_id}: its original YouTube channel is no longer connected. No other channel will be used.`);
              selectedChannel = null;
            }
          } else {
            selectedChannel = await YoutubeChannel.findDefault(user.id);
            if (!selectedChannel) {
              const channels = await YoutubeChannel.findAll(user.id);
              selectedChannel = channels[0];
            }
          }

          if (selectedChannel && selectedChannel.access_token) {
            const oauth2Client = new google.auth.OAuth2(
              user.youtube_client_id,
              decrypt(user.youtube_client_secret),
              getRedirectUri(user)
            );

            oauth2Client.setCredentials({
              access_token: decrypt(selectedChannel.access_token),
              refresh_token: decrypt(selectedChannel.refresh_token)
            });

            const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

            await youtube.liveBroadcasts.transition({
              part: ['status'],
              id: rotationStream.youtube_broadcast_id,
              broadcastStatus: 'complete'
            });

            // A New Rotation can be public while live, then keep only its replay
            // accessible by link once YouTube has completed the broadcast.
            if (Number(rotation.unlist_replay_after_live) === 1) {
              // Do this after `complete`; YouTube can briefly return 404 while
              // it creates the replay video, so the helper retries without
              // delaying the next scheduled rotation.
              await makeReplayUnlisted(youtube, rotationStream.youtube_broadcast_id);
            }

            // New Rotations can archive each completed live into a chosen YouTube playlist.
            if (rotation.youtube_playlist_id) {
              // Normally this has already happened when the live started.
              // Keeping this call makes the end-of-live path a safe fallback
              // for a temporary YouTube playlist API failure.
              await addBroadcastToRotationPlaylist(youtube, rotation, rotationStream.youtube_broadcast_id);
            }
          }
        } catch (ytError) {
          console.error('[RotationService] Error completing YouTube broadcast:', ytError.message);
        }
      }
    }

    return { success: true };
  } catch (error) {
    console.error('[RotationService] Error stopping rotation stream:', error);
    return { success: false, error: error.message };
  }
}

async function activateRotation(rotationId) {
  try {
    const rotation = await Rotation.findById(rotationId);
    if (!rotation) {
      return { success: false, error: 'Rotation not found' };
    }

    const now = new Date();
    const originalStart = parseLocalDateTime(rotation.start_time);
    const originalEnd = parseLocalDateTime(rotation.end_time);
    
    let nextStart = new Date(now);
    let nextEnd = new Date(now);
    
    nextStart.setHours(originalStart.getHours(), originalStart.getMinutes(), 0, 0);
    nextEnd.setHours(originalEnd.getHours(), originalEnd.getMinutes(), 0, 0);
    
    if (nextEnd <= nextStart) {
      nextEnd.setDate(nextEnd.getDate() + 1);
    }
    
    if (now >= nextStart) {
      nextStart.setDate(nextStart.getDate() + 1);
      nextEnd.setDate(nextEnd.getDate() + 1);
    }
    
    const updateData = {
      status: 'active',
      current_index: 0,
      start_time: formatLocalDateTime(nextStart),
      end_time: formatLocalDateTime(nextEnd)
    };
    
    console.log(`[RotationService] Activating rotation ${rotationId} for ${formatLocalDateTime(nextStart)} - ${formatLocalDateTime(nextEnd)}`);

    await Rotation.update(rotationId, updateData);
    return { success: true };
  } catch (error) {
    console.error('[RotationService] Error activating rotation:', error);
    return { success: false, error: error.message };
  }
}

async function pauseRotation(rotationId) {
  try {
    const rotation = await Rotation.findByIdWithItems(rotationId);
    if (!rotation) return { success: false, error: 'Rotation not found' };

    for (const item of rotation.items) {
      const streamKey = `${rotationId}_${item.id}`;
      if (activeRotationStreams.has(streamKey)) {
        await stopRotationStream(rotation, item);
        activeRotationStreams.delete(streamKey);
        loggedAlreadyRunning.delete(streamKey);
      }
      failedRotationStarts.delete(streamKey);
    }

    await Rotation.update(rotationId, { status: 'paused' });
    return { success: true };
  } catch (error) {
    console.error('[RotationService] Error pausing rotation:', error);
    return { success: false, error: error.message };
  }
}

async function stopRotation(rotationId) {
  try {
    const rotation = await Rotation.findByIdWithItems(rotationId);
    if (!rotation) return { success: false, error: 'Rotation not found' };

    for (const item of rotation.items) {
      const streamKey = `${rotationId}_${item.id}`;
      if (activeRotationStreams.has(streamKey)) {
        await stopRotationStream(rotation, item);
        activeRotationStreams.delete(streamKey);
        loggedAlreadyRunning.delete(streamKey);
      }
      failedRotationStarts.delete(streamKey);
    }

    await Rotation.update(rotationId, { status: 'inactive', current_index: 0 });
    return { success: true };
  } catch (error) {
    console.error('[RotationService] Error stopping rotation:', error);
    return { success: false, error: error.message };
  }
}

function shutdown() {
  console.log('[RotationService] Shutting down rotation service...');
  if (checkIntervalId) {
    clearInterval(checkIntervalId);
    checkIntervalId = null;
  }
  
  // PM2/application restart must not stop managed FFmpeg. The maps are only
  // local bookkeeping and are reconstructed from verified live streams.
  activeRotationStreams.clear();
  failedRotationStarts.clear();
}

module.exports = {
  init,
  shutdown,
  checkRotations,
  startRotationStream,
  stopRotationStream,
  activateRotation,
  pauseRotation,
  stopRotation
};
