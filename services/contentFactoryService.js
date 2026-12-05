const path = require('path');
const fs = require('fs-extra');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
const { paths } = require('../utils/storage');
const Video = require('../models/Video');
const Job = require('../models/ContentFactoryJob');
const User = require('../models/User');
const YoutubeChannel = require('../models/YoutubeChannel');
const { google } = require('googleapis');
const { decrypt } = require('../utils/encryption');
const { spawn } = require('child_process');
const { db } = require('../db/database');
ffmpeg.setFfmpegPath(ffmpegPath);
// A process restart must not leave a job permanently stuck in processing.
db.run("UPDATE content_factory_jobs SET status='queued', progress=0, error_message=NULL WHERE status='processing'", () => {});

const safeLocal = value => {
  if (typeof value !== 'string' || !value.startsWith('/uploads/')) throw new Error('Invalid asset path');
  const full = path.resolve(__dirname,'..','public',value.replace(/^\//,''));
  if (!full.startsWith(path.resolve(__dirname,'..','public','uploads')+path.sep)) throw new Error('Asset path outside storage');
  return full;
};
const dimensions = { '16:9': ['1280','720'], '9:16': ['720','1280'], '1:1': ['1080','1080'] };
async function render(job) {
  const audio=await Video.findById(job.audio_id); const bg=await Video.findById(job.background_id);
  if(!audio || !bg) throw new Error('Audio or background asset not found');
  const audioPath=safeLocal(audio.filepath), bgPath=safeLocal(bg.filepath);
  const [w,h]=(dimensions[job.aspect_ratio]||dimensions['16:9']);
  const output=path.join(paths.contentFactory,`${job.id}.mp4`); const temp=path.join(paths.contentFactoryTemp,job.id);
  await fs.ensureDir(temp);
  if(job.karaoke_enabled){
    const transcriptPath=path.join(temp,'karaoke.json');
    await new Promise((resolve,reject)=>{const py=spawn(process.env.PYTHON_BIN||'python',['workers/transcribe.py',audioPath,job.karaoke_model||'small',transcriptPath],{cwd:path.resolve(__dirname,'..'),stdio:['ignore','ignore','pipe']});let err='';py.stderr.on('data',d=>{err+=d.toString()});py.on('error',reject);py.on('close',code=>code===0?resolve():reject(new Error(err||`faster-whisper exited with code ${code}`)));});
    await Job.update(job.id,{karaoke_json_path:`/uploads/content-factory/temp/${job.id}/karaoke.json`});
  }
  const vf=[`scale=${w}:${h}:force_original_aspect_ratio=increase`,`crop=${w}:${h}`];
  if(job.overlay_text) vf.push(`drawtext=text='${String(job.overlay_text).replace(/[^a-zA-Z0-9 _.,!?-]/g,'').slice(0,160)}':fontcolor=white:fontsize=36:x=(w-text_w)/2:y=h-100:box=1:boxcolor=black@0.45`);
  const input=ffmpeg(); input.input(bgPath);
  if(/\.(jpg|jpeg|png|gif|webp)$/i.test(bgPath)) input.inputOptions(['-loop','1']);
  else if(job.loop_mode==='loop') input.inputOptions(['-stream_loop','-1']);
  input.input(audioPath);
  let displayedProgress=1; const progressTimer=setInterval(()=>{displayedProgress=Math.min(95,displayedProgress+1);Job.update(job.id,{progress:displayedProgress,status:'processing'});},1000);
  const common=['-map',job.visualizer_enabled?'[visual]':'0:v:0','-map','1:a:0','-t',String(job.duration),'-shortest','-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-movflags','+faststart'];
  input.outputOptions(common);
  if(job.visualizer_enabled){
    const base=[{filter:'scale',options:`${w}:${h}:force_original_aspect_ratio=increase`,inputs:'0:v',outputs:'base1'},{filter:'crop',options:`${w}:${h}`,inputs:'base1',outputs:'base2'}];
    if(job.overlay_text) base.push({filter:'drawtext',options:{text:String(job.overlay_text).replace(/[^a-zA-Z0-9 _.,!?-]/g,'').slice(0,160),fontcolor:'white',fontsize:36,x:'(w-text_w)/2',y:'h-100',box:1,boxcolor:'black@0.45'},inputs:'base2',outputs:'base'});
    else base.push({filter:'null',inputs:'base2',outputs:'base'});
    base.push({filter:'showwaves',options:'s=900x160:mode=line:colors=0x00aaff',inputs:'1:a',outputs:'wave'});
    base.push({filter:'overlay',options:{x:'(main_w-overlay_w)/2',y:'main_h-overlay_h-35'},inputs:['base','wave'],outputs:'visual'});
    input.complexFilter(base);
  } else input.videoFilters(vf);
  input.on('progress',p=>{if(Number.isFinite(p.percent)){displayedProgress=Math.max(displayedProgress,Math.min(95,Math.round(p.percent)));Job.update(job.id,{progress:displayedProgress,status:'processing'});}});
  if(!job.visualizer_enabled){ if(job.fade_in) input.videoFilters(`fade=t=in:st=0:d=1`); if(job.fade_out) input.videoFilters(`fade=t=out:st=${Math.max(0,job.duration-1)}:d=1`); }
  try { await new Promise((resolve,reject)=>input.save(output).on('end',resolve).on('error',reject)); } finally { clearInterval(progressTimer); }
  const stat=await fs.stat(output); const result=await Video.create({title:job.title,filepath:`/uploads/content-factory/${job.id}.mp4`,thumbnail_path:job.thumbnail_path,file_size:stat.size,duration:job.duration,format:'mp4',resolution:`${w}x${h}`,user_id:job.user_id});
  await fs.remove(temp); await Job.update(job.id,{status:'completed',progress:100,output_video_id:result.id,output_filepath:result.filepath,completed_at:new Date().toISOString()});
}
let running=false;
async function uploadToYouTube(job, channelId, baseUrl) {
  const user=await User.findById(job.user_id); const channel=await YoutubeChannel.findById(channelId);
  if(!user?.youtube_client_id||!user?.youtube_client_secret||!channel?.access_token||!channel?.refresh_token) throw new Error('YouTube channel is not connected');
  const auth=new google.auth.OAuth2(user.youtube_client_id,decrypt(user.youtube_client_secret),`${baseUrl}/auth/youtube/callback`);
  auth.setCredentials({access_token:decrypt(channel.access_token),refresh_token:decrypt(channel.refresh_token)});
  const youtube=google.youtube({version:'v3',auth}); const file=safeLocal(job.output_filepath);
  const response=await youtube.videos.insert({part:'snippet,status',requestBody:{snippet:{title:job.title,categoryId:'22'},status:{privacyStatus:'private'}},media:{body:require('fs').createReadStream(file)}});
  await Job.update(job.id,{youtube_video_id:response.data.id}); return response.data;
}
async function removeJob(job) {
  if (job.status === 'processing') throw new Error('Render sedang berjalan. Tunggu sampai selesai.');
  if (job.output_video_id) { try { await Video.update(job.output_video_id,{thumbnail_path:null}); await Video.delete(job.output_video_id); } catch (e) { console.warn('[ContentFactory] output cleanup:',e.message); } }
  if (job.output_filepath) { try { await fs.remove(safeLocal(job.output_filepath)); } catch (e) {} }
  await Job.delete(job.id);
}
async function pump(){ if(running)return; running=true; try { const {db}=require('../db/database'); db.get("SELECT * FROM content_factory_jobs WHERE status='queued' ORDER BY created_at LIMIT 1",async(e,job)=>{ if(e||!job){running=false;return;} await Job.update(job.id,{status:'processing',progress:1}); try{await render(job);}catch(err){await Job.update(job.id,{status:'failed',error_message:err.message});} running=false; pump(); }); } catch(e){running=false;} }
setInterval(pump,1000); module.exports={pump,render,safeLocal,uploadToYouTube,removeJob};
