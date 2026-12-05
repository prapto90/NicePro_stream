const { google } = require('googleapis');
const { decrypt } = require('../utils/encryption');

async function query({ user, channel, startDate, endDate, metrics, dimensions, filters, sort, maxResults }) {
  const oauth = new google.auth.OAuth2(user.youtube_client_id, decrypt(user.youtube_client_secret), user.youtube_redirect_uri);
  oauth.setCredentials({ access_token: decrypt(channel.access_token), refresh_token: decrypt(channel.refresh_token) });
  const analytics = google.youtubeAnalytics({ version: 'v2', auth: oauth });
  const supportedMetrics = new Set(['views','estimatedMinutesWatched','averageViewDuration','averageViewPercentage','audienceWatchRatio','relativeRetentionPerformance','likes','dislikes','comments','shares','subscribersGained','subscribersLost','videosAddedToPlaylists','videosRemovedFromPlaylists','impressions','impressionClickThroughRate','uniqueViewers','playlistStarts','viewsPerPlaylistStart','averageTimeInPlaylist','redViews','estimatedRedMinutesWatched','liveStreamViews','averageConcurrentViewers','peakConcurrentViewers','estimatedRevenue','estimatedAdRevenue','grossRevenue','monetizedPlaybacks','playbackBasedCpm']);
  const supportedDimensions = new Set(['day','month','video','country','province','ageGroup','gender','subscribedStatus','insightTrafficSourceType','insightPlaybackLocationType','deviceType','operatingSystem','creatorContentType','youtubeProduct','playlist','elapsedVideoTimeRatio','livestreamPosition']);
  const safeMetrics = (metrics || ['views']).filter(x => supportedMetrics.has(x));
  const safeDimensions = (dimensions || ['day']).filter(x => supportedDimensions.has(x));
  if (!safeMetrics.length) throw new Error('No supported analytics metrics requested');
  const result = await analytics.reports.query({ ids: `channel==${channel.channel_id}`, startDate, endDate, metrics: safeMetrics.join(','), dimensions: safeDimensions.join(',') || undefined, filters: filters || undefined, sort: sort || undefined, maxResults: Math.min(Number(maxResults) || 100, 200) });
  const columnHeaders = result.data.columnHeaders || []; const rows = result.data.rows || [];
  const records = rows.map(row => Object.fromEntries(columnHeaders.map((h, i) => [h.name, row[i]])));
  if (dimensions.includes('video') && records.length) {
    const ids = [...new Set(records.map(r => r.video).filter(Boolean))];
    const videoApi = google.youtube({ version: 'v3', auth: oauth }); const details = new Map();
    for (let i=0; i<ids.length; i+=50) { const batch=ids.slice(i,i+50); const response=await videoApi.videos.list({part:['snippet','contentDetails','statistics'],id:batch.join(',')}); (response.data.items||[]).forEach(v=>details.set(v.id,{title:v.snippet?.title||null,description:v.snippet?.description||null,thumbnail:v.snippet?.thumbnails?.high?.url||v.snippet?.thumbnails?.default?.url||null,publishedAt:v.snippet?.publishedAt||null,channelTitle:v.snippet?.channelTitle||null,duration:v.contentDetails?.duration||null,publicViews:v.statistics?.viewCount||null})); }
    records.forEach(r=>{ if(r.video && details.has(r.video)) r.videoDetails=details.get(r.video); });
  }
  return { channel: { id: channel.channel_id, name: channel.channel_name }, period: { startDate, endDate }, metrics: safeMetrics, dimensions, columnHeaders, rows, records };
}

const presets = {
  channel_overview: [['day',['views','estimatedMinutesWatched','averageViewDuration','averageViewPercentage','likes','comments','subscribersGained','subscribersLost']], ['country',['views','estimatedMinutesWatched']], ['insightTrafficSourceType',['views','estimatedMinutesWatched']], ['deviceType',['views','estimatedMinutesWatched']]],
  video_performance: [['video',['views','estimatedMinutesWatched','averageViewDuration','averageViewPercentage','likes','comments','shares','subscribersGained','subscribersLost']]],
  audience: [['ageGroup,gender',['views','estimatedMinutesWatched']], ['country',['views','estimatedMinutesWatched']], ['subscribedStatus',['views','estimatedMinutesWatched']]],
  traffic_sources: [['insightTrafficSourceType',['views','estimatedMinutesWatched']], ['insightPlaybackLocationType',['views','estimatedMinutesWatched']]],
  retention: [['elapsedVideoTimeRatio',['audienceWatchRatio','relativeRetentionPerformance']]],
  live_stream: [['day',['views','estimatedMinutesWatched','averageViewDuration']]]
};

async function report(args) {
  const selected = args.report === 'full_channel_analysis' ? [...new Set(Object.values(presets).flat())] : presets[args.report];
  if (!selected) throw new Error(`Unknown report preset. Supported: ${Object.keys(presets).join(', ')}, full_channel_analysis`);
  const results = {};
  for (const [dimensions, metrics] of selected) {
    try { results[dimensions] = await query({ ...args, dimensions: dimensions.split(','), metrics }); }
    catch (error) { results[dimensions] = { error: error.message, skipped: true }; }
  }
  return { channel: results[Object.keys(results)[0]]?.channel, period: { startDate: args.startDate, endDate: args.endDate }, reports: results };
}
module.exports = { query, report };
