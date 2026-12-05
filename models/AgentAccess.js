const { db } = require('../db/database');
const { v4: uuidv4 } = require('uuid');
class AgentAccess {
  static list(userId) { return new Promise((resolve, reject) => db.all('SELECT id,name,key_prefix,expires_at,revoked_at,last_used_at,created_at FROM agent_api_keys WHERE user_id=? ORDER BY created_at DESC',[userId],(e,r)=>e?reject(e):resolve(r||[]))); }
  static create(userId, name, keyHash, prefix, expiresAt, channels) { return new Promise((resolve,reject)=>db.serialize(()=>{ const id=uuidv4(); db.run('INSERT INTO agent_api_keys (id,user_id,name,key_hash,key_prefix,expires_at) VALUES (?,?,?,?,?,?)',[id,userId,name,keyHash,prefix,expiresAt||null],e=>{if(e)return reject(e); const stmt=db.prepare('INSERT INTO agent_channel_access (api_key_id,youtube_channel_id) VALUES (?,?)'); channels.forEach(c=>stmt.run(id,c)); stmt.finalize(err=>err?reject(err):resolve({id}));}); })); }
  static revoke(id,userId) { return new Promise((resolve,reject)=>db.run('UPDATE agent_api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?',[id,userId],function(e){e?reject(e):resolve(this.changes>0)})); }
  static channels(id) { return new Promise((resolve,reject)=>db.all('SELECT youtube_channel_id FROM agent_channel_access WHERE api_key_id=?',[id],(e,r)=>e?reject(e):resolve((r||[]).map(x=>x.youtube_channel_id)))); }
  static findByHash(hash) { return new Promise((resolve,reject)=>db.get('SELECT * FROM agent_api_keys WHERE key_hash=?',[hash],(e,r)=>e?reject(e):resolve(r))); }
  static touch(id) { db.run('UPDATE agent_api_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=?',[id]); }
  static audit(userId,keyId,action,channelId,meta) { db.run('INSERT INTO agent_audit_logs (user_id,api_key_id,action,channel_id,request_meta) VALUES (?,?,?,?,?)',[userId,keyId,action,channelId,JSON.stringify(meta||{})]); }
}
module.exports = AgentAccess;
