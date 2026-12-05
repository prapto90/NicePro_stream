const { v4: uuidv4 } = require('uuid');
const { db } = require('../db/database');

class ContentFactoryJob {
  static create(data) {
    const id = uuidv4(); const now = new Date().toISOString();
    return new Promise((resolve, reject) => db.run(`INSERT INTO content_factory_jobs
      (id,user_id,title,audio_id,background_id,thumbnail_path,duration,aspect_ratio,resolution,crop_position,overlay_text,visualizer_enabled,fade_in,fade_out,loop_mode,status,progress,karaoke_enabled,karaoke_model,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [id,data.user_id,data.title,data.audio_id,data.background_id,data.thumbnail_path,data.duration,data.aspect_ratio,data.resolution,data.crop_position,data.overlay_text,data.visualizer_enabled?1:0,data.fade_in?1:0,data.fade_out?1:0,data.loop_mode||'loop','queued',0,data.karaoke_enabled?1:0,data.karaoke_model||'small',now,now], function(err){ if(err)return reject(err); resolve({id,...data,status:'queued',progress:0}); }));
  }
  static findById(id,userId) { return new Promise((resolve,reject)=>db.get('SELECT * FROM content_factory_jobs WHERE id=? AND user_id=?',[id,userId],(e,r)=>e?reject(e):resolve(r))); }
  static list(userId) { return new Promise((resolve,reject)=>db.all('SELECT * FROM content_factory_jobs WHERE user_id=? ORDER BY created_at DESC',[userId],(e,r)=>e?reject(e):resolve(r||[]))); }
  static update(id, fields) { const keys=Object.keys(fields); const vals=keys.map(k=>fields[k]); return new Promise((resolve,reject)=>db.run(`UPDATE content_factory_jobs SET ${keys.map(k=>`${k}=?`).join(',')},updated_at=CURRENT_TIMESTAMP WHERE id=?`,[...vals,id],e=>e?reject(e):resolve())); }
  static delete(id) { return new Promise((resolve,reject)=>db.run('DELETE FROM content_factory_jobs WHERE id=?',[id],e=>e?reject(e):resolve())); }
}
module.exports = ContentFactoryJob;
