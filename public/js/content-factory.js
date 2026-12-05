const form=document.getElementById('factoryForm');
const audioFolder=document.getElementById('factoryAudioFolder');
const visualFolder=document.getElementById('factoryVisualFolder');
const audioSelect=document.getElementById('factoryAudioId');
const visualSelect=document.getElementById('factoryBackgroundId');
const summary=document.getElementById('folderSummary');
let assets=[];
const karaokeBox=document.createElement('div');karaokeBox.className='flex items-center gap-3 text-sm';karaokeBox.innerHTML='<label><input id="karaokeEnabled" type="checkbox"> Karaoke text</label><select id="karaokeModel" class="factory-input rounded px-2 py-1"><option value="small" selected>Small (default)</option><option value="tiny">Tiny</option><option value="medium">Medium</option></select>';form?.querySelector('button[type="submit"],button:last-of-type')?.before(karaokeBox);
const durationInput=form?.querySelector('input[name="duration"]'); if(durationInput){durationInput.name='durationMinutes';durationInput.placeholder='60';const label=durationInput.closest('label');if(label)label.querySelector('span').textContent='Durasi (menit)';}
fetch('/api/content-factory/assets').then(r=>r.json()).then(x=>{assets=x.assets||[];audioFolder?.addEventListener('change',chooseAssets);visualFolder?.addEventListener('change',chooseAssets);});
function randomItem(items){return items.length?items[Math.floor(Math.random()*items.length)]:null;}
function inFolder(item,id){return id==='root'?!item.folder_id:String(item.folder_id||'')===id;}
function chooseAssets(){
  const audios=assets.filter(v=>inFolder(v,audioFolder.value)&&v.filepath.includes('/audio/'));
  const visuals=assets.filter(v=>inFolder(v,visualFolder.value)&&!v.filepath.includes('/audio/'));
  const images=visuals.filter(v=>/\.(jpg|jpeg|png|gif|webp)$/i.test(v.filepath));
  const audio=randomItem(audios), visual=randomItem(images.length?images:visuals);
  audioSelect.innerHTML=audio?`<option value="${audio.id}">${audio.title}</option>`:'';
  visualSelect.innerHTML=visual?`<option value="${visual.id}">${visual.title}</option>`:'';
  document.getElementById('factoryThumbnailPath').value=visual?.thumbnail_path||'';
  summary.textContent=audio&&visual?'✓ Folder dipilih. Musik dan visual akan diacak otomatis; thumbnail memakai thumbnail visual.':'Folder yang dipilih belum memiliki aset yang sesuai.';
}
form?.addEventListener('submit',async e=>{e.preventDefault();chooseAssets();if(!audioSelect.value||!visualSelect.value){document.getElementById('factoryMessage').textContent='Pilih folder yang memiliki audio dan visual.';return;}const d=Object.fromEntries(new FormData(form));d.visualizerEnabled=form.visualizerEnabled.checked;d.fadeIn=form.fadeIn.checked;d.fadeOut=form.fadeOut.checked;d.karaokeEnabled=document.getElementById('karaokeEnabled').checked;d.karaokeModel=document.getElementById('karaokeModel').value;d.duration=Number(d.durationMinutes)*60;delete d.durationMinutes;const r=await fetch('/api/content-factory/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)});const x=await r.json();document.getElementById('factoryMessage').textContent=x.success?'Render masuk antrean dan akan diproses.':'Error: '+x.error;if(x.success)setTimeout(()=>location.reload(),600);});
async function retryJob(id){await fetch('/api/content-factory/jobs/'+id+'/retry',{method:'POST'});location.reload();}
fetch('/api/content-factory/jobs').then(r=>r.json()).then(x=>{const cards=[...document.querySelectorAll('#jobs > div')];(x.jobs||[]).forEach((j,i)=>{const card=cards[i];if(!card)return;const b=document.createElement('button');b.className='text-gray-400 hover:text-red-400 ml-3';b.innerHTML='<i class="ti ti-trash mr-1"></i>Hapus';b.onclick=()=>deleteJob(j.id);card.appendChild(b);});});
async function deleteJob(id){if(!confirm('Hapus pekerjaan dan hasil render ini?'))return;const r=await fetch('/api/content-factory/jobs/'+id,{method:'DELETE'});const x=await r.json();if(!x.success){alert(x.error||'Gagal menghapus pekerjaan');return;}location.reload();}
async function uploadJob(id){const channelId=prompt('Masukkan ID channel YouTube yang sudah terhubung:');if(!channelId)return;const r=await fetch('/api/content-factory/jobs/'+id+'/upload-youtube',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channelId})});const x=await r.json();alert(x.success?'Video berhasil diupload ke YouTube.':(x.error||'Upload gagal.'));}
async function refreshRenderCards(){const r=await fetch('/api/content-factory/jobs');if(!r.ok)return;const x=await r.json();const cards=[...document.querySelectorAll('#jobs > div.rounded-xl')];(x.jobs||[]).forEach((j,i)=>{const card=cards[i];if(!card)return;const status=card.querySelector('.text-gray-400');const bar=card.querySelector('.bg-blue-500');if(status)status.textContent=`${j.status} · ${j.progress||0}%`;if(bar)bar.style.width=`${j.progress||0}%`;});}
setInterval(refreshRenderCards,3000);
