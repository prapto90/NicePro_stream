import json, sys
from faster_whisper import WhisperModel

if len(sys.argv) != 4:
    raise SystemExit('Usage: transcribe.py AUDIO_PATH MODEL OUTPUT_JSON')
audio_path, model_name, output_path = sys.argv[1:]
if model_name not in {'tiny', 'small', 'medium'}:
    raise SystemExit('Invalid model')
model = WhisperModel(model_name, device='cpu', compute_type='int8')
segments, info = model.transcribe(audio_path, word_timestamps=True, vad_filter=True)
payload = {'language': info.language, 'duration': info.duration, 'segments': []}
for segment in segments:
    words = [{'start': w.start, 'end': w.end, 'text': w.word.strip()} for w in (segment.words or [])]
    payload['segments'].append({'start': segment.start, 'end': segment.end, 'text': segment.text.strip(), 'words': words})
with open(output_path, 'w', encoding='utf-8') as f:
    json.dump(payload, f, ensure_ascii=False)
