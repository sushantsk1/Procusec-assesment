'use strict';
const $ = id => document.getElementById(id);
const state = {recording:false, stopping:false, ready:false, context:null, stream:null,
  node:null, source:null, timer:null, chain:Promise.resolve(), pending:0, failed:false,
  saving:false, duration:0, startedAt:0, language:'hi', savedId:null, dirty:false, rows:[], selectedId:null};
async function api(path, options = {}) {
  const response = await fetch(path, options);
  if (response.status === 204) return null;
  const body = await response.json();
  if (!response.ok) {
    const detail = Array.isArray(body.detail) ? body.detail.map(item => item.msg).join('; ') : body.detail;
    throw new Error(detail || 'Request failed (' + response.status + ')');
  }
  return body;
}
function message(text, error = false) { $('status').textContent = text; $('status').classList.toggle('error', error); }
function countWords() { $('word-count').textContent = ($('live-text').value.trim().match(/\S+/gu) || []).length + ' words'; }
function controls() {
  $('record').disabled = !state.ready || state.recording || state.stopping || state.saving;
  $('stop').disabled = !state.recording || state.stopping;
  $('save').disabled = state.recording || state.stopping || state.saving;
  $('language').disabled = state.recording || state.stopping;
  $('live-text').readOnly = state.recording || state.stopping || state.saving;
  $('title').disabled = state.saving;
  $('recording-state').textContent = state.stopping ? 'Processing' : state.recording ? 'Recording' : state.ready ? 'Ready' : 'Loading';
  document.body.classList.toggle('recording', state.recording);
}
function releaseMicrophone() {
  clearInterval(state.timer);
  state.stream?.getTracks().forEach(track => track.stop());
  state.source?.disconnect(); state.node?.disconnect();
  if (state.context && state.context.state !== 'closed') state.context.close().catch(() => {});
}
function queueAudio(pcm) {
  const rate = state.context.sampleRate;
  const buffer = new ArrayBuffer(pcm.length * 4), view = new DataView(buffer);
  for (let i = 0; i < pcm.length; i++) view.setFloat32(i * 4, pcm[i], true);
  state.pending++;
  state.chain = state.chain.then(async () => {
    try {
      if (state.failed) return;
      const result = await api('/api/transcribe?sample_rate=' + rate + '&language=' + state.language, {
        method:'POST', headers:{'Content-Type':'application/octet-stream'}, body:buffer,
        signal:AbortSignal.timeout(120000),
      });
      state.duration += result.duration_seconds;
      if (result.omitted_unclear_audio) state.unclear = true;
      if (result.text) {
        $('live-text').value = [$('live-text').value, result.text].filter(Boolean).join(' ');
        state.dirty = true; countWords();
      }
      if (!state.stopping) message('Listening. ' + state.duration.toFixed(1) + 's processed' +
        (state.pending > 1 ? '; ' + (state.pending - 1) + ' chunks queued.' : '.'));
    } catch (error) {
      state.failed = true; state.failureMessage = error.message;
      if (state.recording) void stopRecording();
    } finally { state.pending--; }
  });
  if (state.pending >= 8 && state.recording && !state.stopping) {
    state.stopReason = 'Processing fell behind. Recording stopped to limit the queue.';
    void stopRecording();
  }
}
async function startRecording() {
  if (state.recording || state.stopping || state.saving || !state.ready) return;
  if (state.dirty && !window.confirm('Start a new recording and discard the unsaved text?')) return;
  $('record').disabled = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)
      throw new Error('Use a current Chrome or Edge browser at http://localhost:8000.');
    state.context = new AudioContext(); await state.context.resume();
    await state.context.audioWorklet.addModule('/static/recorder-worklet.js');
    state.stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}});
    state.source = state.context.createMediaStreamSource(state.stream);
    state.node = new AudioWorkletNode(state.context, 'pcm-recorder');
    state.chain = Promise.resolve(); state.pending = 0; state.failed = false;
    state.duration = 0; state.unclear = false; state.savedId = null; state.dirty = false;
    state.stopReason = ''; state.language = $('language').value;
    $('live-text').value = ''; $('title').value = ''; countWords();
    state.node.port.onmessage = event => { if (event.data.type === 'audio') queueAudio(event.data.pcm); };
    state.source.connect(state.node); state.node.connect(state.context.destination);
    state.recording = true; state.startedAt = Date.now(); controls();
    const tick = () => {
      const seconds = Math.floor((Date.now() - state.startedAt) / 1000);
      $('timer').textContent = String(Math.floor(seconds / 60)).padStart(2,'0') + ':' + String(seconds % 60).padStart(2,'0');
      if (seconds >= 120 && !state.stopping) { state.stopReason = 'Two-minute recording limit reached.'; void stopRecording(); }
    };
    tick(); state.timer = setInterval(tick, 500);
    message('Listening. Speak now; the first text appears after about 4 seconds plus processing time.');
    state.stream.getAudioTracks()[0].onended = () => { if (state.recording && !state.stopping) void stopRecording(); };
  } catch (error) {
    releaseMicrophone(); state.recording = false; controls(); message('Could not record: ' + error.message, true);
  }
}
async function stopRecording() {
  if (!state.recording || state.stopping) return;
  state.stopping = true; controls(); clearInterval(state.timer);
  message('Stopping the microphone and processing the remaining audio...');
  try {
    // Worklet sends its partial chunk before acknowledging Stop.
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Final audio could not be flushed.')), 3000);
      state.node.port.onmessage = event => {
        if (event.data.type === 'audio') queueAudio(event.data.pcm);
        if (event.data.type === 'stopped') { clearTimeout(timeout); resolve(); }
      };
      state.node.port.postMessage('stop');
    });
  } catch (error) { state.failed = true; state.failureMessage = error.message; }
  releaseMicrophone(); await state.chain;
  state.recording = false; state.stopping = false; controls();
  if (state.failed) message('Processing failed: ' + state.failureMessage + '. Only completed chunks are shown; you can save that text.', true);
  else message((state.stopReason ? state.stopReason + ' ' : '') + 'Stopped. ' + state.duration.toFixed(1) + 's processed. Review and save your transcript.' + (state.unclear ? ' Some unclear audio was omitted.' : ''));
}
$('record').addEventListener('click', startRecording);
$('stop').addEventListener('click', stopRecording);
$('live-text').addEventListener('input', () => { state.dirty = true; countWords(); });
$('title').addEventListener('input', () => { state.dirty = true; });
$('save').addEventListener('click', async () => {
  const text = $('live-text').value.trim();
  if (!text) { message('Record or type some text before saving.', true); $('live-text').focus(); return; }
  const title = $('title').value.trim() || 'Recording ' + new Date().toLocaleString(); state.saving = true; controls();
  try {
    const path = state.savedId ? '/api/transcripts/' + state.savedId : '/api/transcripts';
    const payload = state.savedId ? {title, text} : {title, text, duration_seconds:state.duration, language:state.language};
    const row = await api(path, {method:state.savedId ? 'PATCH' : 'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)});
    state.savedId = row.id; state.dirty = false; $('title').value = row.title;
    message('Transcript saved to your history.'); await loadHistory();
  } catch (error) { message('Could not save: ' + error.message, true); }
  finally { state.saving = false; controls(); }
});
function node(tag, className, text) {
  const element = document.createElement(tag); if (className) element.className = className;
  if (text !== undefined) element.textContent = text; return element;
}
function renderHistory() {
  const container = $('history-list'); container.replaceChildren();
  const term = $('search').value.trim().toLocaleLowerCase();
  const rows = state.rows.filter(row => (row.title + ' ' + row.text).toLocaleLowerCase().includes(term));
  $('history-count').textContent = state.rows.length;
  if (!rows.length) {
    const empty = node('div','empty-state');
    empty.append(node('strong','',term ? 'No matching transcripts' : 'Your next thought starts here'));
    empty.append(node('p','',term ? 'Try another search.' : 'Record something above, then save it to build your library.'));
    container.append(empty); return;
  }
  for (const row of rows) {
    const card = node('article','history-card'), top = node('div','card-top'), details = node('div');
    details.append(node('h3','card-title',row.title));
    details.append(node('span','card-meta',new Date(row.created_at).toLocaleString() + ' / ' + row.duration_seconds.toFixed(1) + 's / ' + ({auto:'Hindi + English',hi:'Hindi',en:'English'}[row.language] || row.language)));
    const actions = node('div','card-actions');
    const edit = node('button','text-button','Edit'), remove = node('button','text-button delete','Delete');
    edit.setAttribute('aria-label','Edit ' + row.title); remove.setAttribute('aria-label','Delete ' + row.title);
    edit.onclick = () => { state.selectedId = row.id; $('edit-title').value = row.title; $('edit-text').value = row.text; $('edit-error').textContent = ''; $('edit-dialog').showModal(); };
    remove.onclick = () => { state.selectedId = row.id; $('delete-error').textContent = ''; $('delete-dialog').showModal(); };
    actions.append(edit,remove); top.append(details,actions); card.append(top,node('p','card-text',row.text)); container.append(card);
  }
}
async function loadHistory() {
  try { state.rows = await api('/api/transcripts'); $('history-notice').textContent = ''; renderHistory(); }
  catch (error) { $('history-notice').textContent = 'Could not load history: ' + error.message; }
}
$('search').addEventListener('input',renderHistory);
$('close-edit').onclick = () => $('edit-dialog').close();
$('edit-form').onsubmit = async event => {
  event.preventDefault(); const submit = event.submitter; submit.disabled = true;
  try {
    const row = await api('/api/transcripts/' + state.selectedId, {method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({title:$('edit-title').value,text:$('edit-text').value})});
    if (state.savedId === row.id && !state.dirty) { $('title').value = row.title; $('live-text').value = row.text; countWords(); }
    $('edit-dialog').close(); await loadHistory();
  } catch (error) { $('edit-error').textContent = error.message; }
  finally { submit.disabled = false; }
};
$('cancel-delete').onclick = () => $('delete-dialog').close();
$('confirm-delete').onclick = async () => {
  $('confirm-delete').disabled = true;
  try {
    await api('/api/transcripts/' + state.selectedId, {method:'DELETE'});
    if (state.savedId === state.selectedId) { state.savedId = null; state.dirty = Boolean($('live-text').value.trim()); }
    $('delete-dialog').close(); await loadHistory();
  } catch (error) { $('delete-error').textContent = error.message; }
  finally { $('confirm-delete').disabled = false; }
};
async function checkModel() {
  try {
    const result = await api('/api/status');
    if (result.error) { message('Model could not load: ' + result.error + '. Restart the server after fixing the error.',true); return; }
    state.ready = result.ready; controls();
    if (result.ready) { message('Ready: ' + result.model + ' model on ' + result.device.toUpperCase() + '. Hindi mode is selected; choose English or auto detection when needed.' + (result.warning ? ' ' + result.warning : '')); return; }
  } catch (_) { message('Waiting for the local server. Check that it is running.',true); }
  setTimeout(checkModel,2000);
}
window.addEventListener('beforeunload',event => { if (state.recording || state.dirty) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('pagehide',releaseMicrophone);
void loadHistory(); void checkModel();
