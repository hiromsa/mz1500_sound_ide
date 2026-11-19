import json
import os
import re as regex
import struct
import wave
import numpy as np

DLS_PATH = r"C:\Windows\System32\drivers\gm.dls"
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKBENCH_DIR = os.path.join(ROOT_DIR, ".workbench")
WAV_DIR = os.path.join(WORKBENCH_DIR, "gm_wavs")
MANIFEST_PATH = os.path.join(WORKBENCH_DIR, "manifest.json")
os.makedirs(WAV_DIR, exist_ok=True)

GM_CATEGORIES = [
    "Piano", "Chromatic Perc", "Organ", "Guitar",
    "Bass", "Strings", "Ensemble", "Brass",
    "Reed", "Pipe", "Synth Lead", "Synth Pad",
    "Synth FX", "Ethnic", "Percussive", "Sound FX",
]

GM_MELODIC_NAMES = [
    "Acoustic Grand Piano", "Bright Acoustic Piano", "Electric Grand Piano", "Honky-tonk Piano",
    "Electric Piano 1", "Electric Piano 2", "Harpsichord", "Clavi",
    "Celesta", "Glockenspiel", "Music Box", "Vibraphone",
    "Marimba", "Xylophone", "Tubular Bells", "Dulcimer",
    "Drawbar Organ", "Percussive Organ", "Rock Organ", "Church Organ",
    "Reed Organ", "Accordion", "Harmonica", "Tango Accordion",
    "Acoustic Guitar (nylon)", "Acoustic Guitar (steel)", "Electric Guitar (jazz)", "Electric Guitar (clean)",
    "Electric Guitar (muted)", "Overdriven Guitar", "Distortion Guitar", "Guitar Harmonics",
    "Acoustic Bass", "Electric Bass (finger)", "Electric Bass (pick)", "Fretless Bass",
    "Slap Bass 1", "Slap Bass 2", "Synth Bass 1", "Synth Bass 2",
    "Violin", "Viola", "Cello", "Contrabass",
    "Tremolo Strings", "Pizzicato Strings", "Orchestral Harp", "Timpani",
    "String Ensemble 1", "String Ensemble 2", "SynthStrings 1", "SynthStrings 2",
    "Choir Aahs", "Voice Oohs", "Synth Voice", "Orchestra Hit",
    "Trumpet", "Trombone", "Tuba", "Muted Trumpet",
    "French Horn", "Brass Section", "SynthBrass 1", "SynthBrass 2",
    "Soprano Sax", "Alto Sax", "Tenor Sax", "Baritone Sax",
    "Oboe", "English Horn", "Bassoon", "Clarinet",
    "Piccolo", "Flute", "Recorder", "Pan Flute",
    "Blown Bottle", "Shakuhachi", "Whistle", "Ocarina",
    "Lead 1 (square)", "Lead 2 (sawtooth)", "Lead 3 (calliope)", "Lead 4 (chiff)",
    "Lead 5 (charang)", "Lead 6 (voice)", "Lead 7 (fifths)", "Lead 8 (bass + lead)",
    "Pad 1 (new age)", "Pad 2 (warm)", "Pad 3 (polysynth)", "Pad 4 (choir)",
    "Pad 5 (bowed)", "Pad 6 (metallic)", "Pad 7 (halo)", "Pad 8 (sweep)",
    "FX 1 (rain)", "FX 2 (soundtrack)", "FX 3 (crystal)", "FX 4 (atmosphere)",
    "FX 5 (brightness)", "FX 6 (goblins)", "FX 7 (echoes)", "FX 8 (sci-fi)",
    "Sitar", "Banjo", "Shamisen", "Koto",
    "Kalimba", "Bag pipe", "Fiddle", "Shanai",
    "Tinkle Bell", "Agogo", "Steel Drums", "Woodblock",
    "Taiko Drum", "Melodic Tom", "Synth Drum", "Reverse Cymbal",
    "Guitar Fret Noise", "Breath Noise", "Seashore", "Bird Tweet",
    "Telephone Ring", "Helicopter", "Applause", "Gunshot",
]

GM_DRUM_NAMES = {
    27: "High Q", 28: "Slap", 29: "Scratch Push", 30: "Scratch Pull",
    31: "Sticks", 32: "Square Click", 33: "Metronome Click", 34: "Metronome Bell",
    35: "Acoustic Bass Drum", 36: "Bass Drum 1", 37: "Side Stick", 38: "Acoustic Snare",
    39: "Hand Clap", 40: "Electric Snare", 41: "Low Floor Tom", 42: "Closed Hi-Hat",
    43: "High Floor Tom", 44: "Pedal Hi-Hat", 45: "Low Tom", 46: "Open Hi-Hat",
    47: "Low-Mid Tom", 48: "Hi-Mid Tom", 49: "Crash Cymbal 1", 50: "High Tom",
    51: "Ride Cymbal 1", 52: "Chinese Cymbal", 53: "Ride Bell", 54: "Tambourine",
    55: "Splash Cymbal", 56: "Cowbell", 57: "Crash Cymbal 2", 58: "Vibraslap",
    59: "Ride Cymbal 2", 60: "Hi Bongo", 61: "Low Bongo", 62: "Mute Hi Conga",
    63: "Open Hi Conga", 64: "Low Conga", 65: "High Timbale", 66: "Low Timbale",
    67: "High Agogo", 68: "Low Agogo", 69: "Cabasa", 70: "Maracas",
    71: "Short Whistle", 72: "Long Whistle", 73: "Short Guiro", 74: "Long Guiro",
    75: "Claves", 76: "Hi Wood Block", 77: "Low Wood Block", 78: "Mute Cuica",
    79: "Open Cuica", 80: "Mute Triangle", 81: "Open Triangle",
    82: "Shaker", 83: "Jingle Bell", 84: "Bell Tree", 85: "Castanets",
    86: "Mute Surdo", 87: "Open Surdo",
}

def slugify(text: str) -> str:
    s = regex.sub(r"[^a-zA-Z0-9]+", "_", text.lower()).strip("_")
    return s

def iter_chunks(data: bytes, start: int, end: int):
    pos = start
    while pos + 8 <= end:
        cid = data[pos:pos+4]
        size = struct.unpack_from("<I", data, pos + 4)[0]
        body_start = pos + 8
        body_end = min(end, body_start + size)
        yield cid, body_start, body_end
        pos = body_start + size + (size & 1)

with open(DLS_PATH, "rb") as f:
    data = f.read()

waves = []
instruments = []

for cid, s, e in iter_chunks(data, 12, len(data)):
    if cid == b"LIST":
        ltype = data[s:s+4]
        if ltype == b"wvpl":
            for wcid, ws, we in iter_chunks(data, s + 4, e):
                if wcid == b"LIST" and data[ws:ws+4] == b"wave":
                    fmt = None
                    pcm = None
                    wsmp = None
                    for subid, ss, se in iter_chunks(data, ws + 4, we):
                        if subid == b"fmt ":
                            fmt = struct.unpack_from("<HHIIHH", data, ss)
                        elif subid == b"data":
                            pcm = data[ss:se]
                        elif subid == b"wsmp":
                            unity, fine, atten, opts, loops = struct.unpack_from("<HhIiI", data, ss + 4)
                            loop_info = None
                            if loops > 0 and ss + 20 + 16 <= se:
                                cb, ltype_l, lstart, llen = struct.unpack_from("<IIII", data, ss + 20)
                                loop_info = (lstart, llen)
                            wsmp = (unity, fine, loop_info)
                    waves.append((fmt, pcm, wsmp))
        elif ltype == b"lins":
            for icid, is_, ie in iter_chunks(data, s + 4, e):
                if icid == b"LIST" and data[is_:is_+4] == b"ins ":
                    name = ""
                    bank = 0
                    prog = 0
                    regions = []
                    for subid, ss, se in iter_chunks(data, is_ + 4, ie):
                        if subid == b"insh":
                            cRegions, ulBank, ulInstrument = struct.unpack_from("<III", data, ss)
                            bank, prog = ulBank, ulInstrument
                        elif subid == b"LIST":
                            stype = data[ss:ss+4]
                            if stype == b"INFO":
                                for infoid, ifs, ife in iter_chunks(data, ss + 4, se):
                                    if infoid == b"INAM":
                                        name = data[ifs:ife].split(b"\x00", 1)[0].decode("latin1", errors="replace").strip()
                            elif stype == b"lrgn":
                                for rcid, rs, re in iter_chunks(data, ss + 4, se):
                                    if rcid == b"LIST" and data[rs:rs+4] == b"rgn ":
                                        key_lo, key_hi = 0, 127
                                        wave_idx = 0
                                        r_wsmp = None
                                        for rsub, rss, rse in iter_chunks(data, rs + 4, re):
                                            if rsub == b"rgnh":
                                                key_lo, key_hi = struct.unpack_from("<HH", data, rss)
                                            elif rsub == b"wlnk":
                                                fusOpts, usPhase, ulChannel, ulTableIdx = struct.unpack_from("<HHII", data, rss)
                                                wave_idx = ulTableIdx
                                            elif rsub == b"wsmp":
                                                unity, fine, atten, opts, loops = struct.unpack_from("<HhIiI", data, rss + 4)
                                                loop_info = None
                                                if loops > 0 and rss + 20 + 16 <= rse:
                                                    cb, ltype_l, lstart, llen = struct.unpack_from("<IIII", data, rss + 20)
                                                    loop_info = (lstart, llen)
                                                r_wsmp = (unity, fine, loop_info)
                                        regions.append((key_lo, key_hi, wave_idx, r_wsmp))
                    instruments.append((bank, prog, name, regions))

def choose_melodic_settings(prog: int):
    # 基準音程
    if (32 <= prog <= 39) or prog in (43, 47, 58, 116, 118):
        midi_note = 36  # C2
    elif prog in (42, 57, 67, 70):
        midi_note = 48  # C3
    elif prog in (8, 9, 10, 72, 73, 74, 75, 78, 79, 123):
        midi_note = 72  # C5
    else:
        midi_note = 60  # C4

    # 減衰系 vs 持続系
    is_decay = (
        (0 <= prog <= 15)
        or (24 <= prog <= 39)
        or prog in (45, 46, 47, 55, 104, 105, 106, 107, 108)
        or (112 <= prog <= 127)
    )
    if is_decay:
        return midi_note, False, 0.85, 0.0, 2.5
    return midi_note, True, 1.0, 0.55, 0.0

def render_region_to_wav(reg, midi_note: int, is_drum: bool, out_filename: str, duration_sec: float, sustain_mode: bool, key_off_sec: float, decay_rate: float):
    _, _, wave_idx, r_wsmp = reg
    fmt, pcm_bytes, w_wsmp = waves[wave_idx]
    fmt_tag, channels, src_sr, _, _, bits = fmt
    if fmt_tag != 1:
        raise ValueError(f"Unsupported format tag {fmt_tag}")

    if bits == 16:
        samples = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
    elif bits == 8:
        samples = (np.frombuffer(pcm_bytes, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"Unsupported bits {bits}")

    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)

    wsmp = r_wsmp or w_wsmp or (60, 0, None)
    unity_note, fine_tune, loop_info = wsmp
    if is_drum:
        semitones = fine_tune / 100.0
    else:
        semitones = (midi_note - unity_note) + (fine_tune / 100.0)
    pitch_ratio = 2.0 ** (semitones / 12.0)

    out_sr = 44100
    step = (src_sr / out_sr) * pitch_ratio
    total_out = int(out_sr * duration_sec)
    out = np.zeros(total_out, dtype=np.float32)

    pos = 0.0
    src_len = len(samples)
    l_start, l_len = loop_info if loop_info and loop_info[1] > 4 else (0, 0)
    l_end = min(src_len, l_start + l_len)

    for i in range(total_out):
        if l_len > 0 and pos >= l_end:
            pos = l_start + ((pos - l_start) % l_len)
        elif pos >= src_len - 1:
            break
        idx = int(pos)
        frac = pos - idx
        s0 = samples[idx]
        s1 = samples[min(idx + 1, src_len - 1)]
        out[i] = s0 + (s1 - s0) * frac
        pos += step

    env = np.ones(total_out, dtype=np.float32)
    if sustain_mode:
        ko_idx = int(out_sr * key_off_sec)
        for i in range(ko_idx, total_out):
            t_rel = (i - ko_idx) / out_sr
            env[i] = np.exp(-t_rel * 10.0)
    else:
        for i in range(total_out):
            t = i / out_sr
            env[i] = np.exp(-t * decay_rate)

    fade = min(441, total_out)
    env[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)

    out *= env
    peak = float(np.max(np.abs(out)))
    if peak > 1e-5:
        out = out * (0.75 / peak)

    pcm16 = np.clip(out * 32767.0, -32768, 32767).astype(np.int16)
    out_path = os.path.join(WAV_DIR, out_filename)
    with wave.open(out_path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(out_sr)
        wf.writeframes(pcm16.tobytes())

manifest = []

# 1. GM1 Melodic 128音色 (Bank 0, Prog 0..127)
for prog in range(128):
    match = [ins for ins in instruments if ins[0] == 0 and ins[1] == prog]
    if not match:
        raise ValueError(f"GM Program {prog} not found")
    _, _, dls_name, regions = match[0]
    midi_note, sustain_mode, duration_sec, key_off_sec, decay_rate = choose_melodic_settings(prog)
    reg = next((r for r in regions if r[0] <= midi_note <= r[1]), regions[0])
    gm_name = GM_MELODIC_NAMES[prog]
    category = GM_CATEGORIES[prog // 8]
    wav_file = f"gm_{prog:03d}_{slugify(gm_name)}.wav"
    render_region_to_wav(reg, midi_note, False, wav_file, duration_sec, sustain_mode, key_off_sec, decay_rate)
    manifest.append({
        "key": f"gm-{prog:03d}",
        "kind": "melodic",
        "program": prog,
        "midiNote": midi_note,
        "name": gm_name,
        "category": category,
        "wavFile": wav_file,
        "envelopeKind": "sustain" if sustain_mode else "decay",
        "keyOffMs": int(round(key_off_sec * 1000)) if sustain_mode else int(round(duration_sec * 1000)),
    })

# 2. Standard Drum Kit 61音色 (Bank 0x80000000, Prog 0)
drum_kit = next((ins for ins in instruments if ins[0] == 0x80000000 and ins[1] == 0), None)
if not drum_kit:
    raise ValueError("Standard Drum Kit not found")

for reg in sorted(drum_kit[3], key=lambda r: r[0]):
    note_num = reg[0]
    drum_name = GM_DRUM_NAMES.get(note_num, f"Drum {note_num}")
    if note_num in (42, 44, 75, 76, 77, 80, 31, 32, 33, 37, 69, 70):
        dur, dr = 0.4, 12.0
    elif note_num in (46, 49, 51, 52, 53, 55, 57, 59, 81, 84):
        dur, dr = 0.95, 2.4
    else:
        dur, dr = 0.55, 6.5
    wav_file = f"drum_{note_num:03d}_{slugify(drum_name)}.wav"
    render_region_to_wav(reg, note_num, True, wav_file, dur, False, 0.0, dr)
    manifest.append({
        "key": f"drum-{note_num:03d}",
        "kind": "drum",
        "program": note_num,
        "midiNote": note_num,
        "name": drum_name,
        "category": "Percussion",
        "wavFile": wav_file,
        "envelopeKind": "decay",
        "keyOffMs": int(round(dur * 1000)),
    })

with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)

print(f"Generated {len(manifest)} WAVs in {WAV_DIR}")
