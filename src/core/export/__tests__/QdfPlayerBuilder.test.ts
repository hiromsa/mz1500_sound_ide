/**
 * QdfPlayerBuilder (.qdf スタジオ / VFD メーター風 複数曲プレイヤー) の検証テスト。
 * - 実サンプル MML 複数曲から VFD プレイヤー実行イメージと .qdf を構築できること
 * - Z80DriverMachine 上で実行し、Text VRAM (0xD000) / Attribute VRAM (0xD800) へ
 *   タイトル・VFD メーター・プレイリストが正しく描画されること
 * - キー入力 (DOWN / 3 / SPACE / L) による曲切替・一時停止・ループ切替が動作すること
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ChipBank } from '../../chips/ChipBank';
import { MmlCompiler } from '../../mml/MmlCompiler';
import { Z80DriverMachine } from '../../player/Z80DriverMachine';
import { QdfImageSize } from '../QdfImageBuilder';
import {
  buildVfdPlayerExecutable,
  buildVfdPlayerQdf,
  encodeMz1500DisplayText,
  estimateVfdPlayerCodeBytes,
  extractMmlHeaderInfo,
  QdfPlayerMaxExecutableSize,
  type QdfPlayerSongInput,
} from '../QdfPlayerBuilder';

const repoRoot = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));

function loadCompiledSample(relativePath: string): QdfPlayerSongInput {
  const source = readFileSync(resolve(repoRoot, relativePath), 'utf8');
  const compiled = new MmlCompiler().compile(source);
  expect(compiled.success).toBe(true);
  expect(compiled.musicData).not.toBeNull();
  const info = extractMmlHeaderInfo(source, relativePath);
  return {
    title: info.title,
    composer: info.composer,
    musicData: compiled.musicData!,
    quarterFrames: compiled.quarterFrames,
  };
}

/** MZ-1500 Display Code を検証用の読みやすい ASCII 文字へ逆変換する (テストデバッグ用)。 */
function decodeVramRow(ram: Uint8Array, row: number): string {
  const base = 0xd000 + row * 40;
  let out = '';
  for (let col = 0; col < 40; col++) {
    const dc = ram[base + col];
    if (dc === 0x00) out += ' ';
    else if (dc >= 0x01 && dc <= 0x1a) out += String.fromCharCode(0x40 + dc);
    else if (dc >= 0x20 && dc <= 0x29) out += String.fromCharCode(0x30 + (dc - 0x20));
    else if (dc === 0x2a) out += '-';
    else if (dc === 0x2b) out += '=';
    else if (dc === 0x2c) out += ',';
    else if (dc === 0x2d) out += '/';
    else if (dc === 0x2e) out += '.';
    else if (dc === 0x34) out += '-';
    else if (dc === 0x35) out += '|';
    else if (dc === 0x43) out += '#';
    else if (dc === 0x44) out += '>';
    else if (dc === 0x4f) out += ':';
    else if (dc === 0x63) out += '#';
    else if (dc === 0x68) out += '(';
    else if (dc === 0x69) out += ')';
    else if (dc === 0x6a) out += '+';
    else if (dc === 0x70) out += '=';
    else if (dc === 0x7b) out += ':';
    else out += '?';
  }
  return out;
}

function bootVfdMachine(executableImage: Uint8Array): Z80DriverMachine {
  const chips = new ChipBank();
  chips.fm.initialize(48000);
  const machine = new Z80DriverMachine(chips);
  // QDF ブート同様、0x1200 に実行イメージをロードし、CB_STATUS は 0x00 スタート
  machine.ram.fill(0);
  machine.ram.set(executableImage, 0x1200);
  machine.ram[0x0038] = 0xc3;
  machine.ram[0x0039] = 0x38;
  machine.ram[0x003a] = 0x10;
  // Z80DriverMachine のプライベート初期化を load と同様に踏むため load 相当後に上書き
  // (load() は musicDataAddress を参照するため、先頭から直接セットして reset する)
  const dummyImage = {
    binary: executableImage,
    musicDataAddress: 0x1200 + executableImage.length,
    labels: new Map<string, number>(),
  };
  machine.load(dummyImage, new Uint8Array(0), false, false);
  for (let f = 0; f < 4; f++) {
    machine.runFrame();
  }
  return machine;
}

describe('QdfPlayerBuilder', () => {
  it('encodes MZ-1500 display text cleanly without lowercase mojibake', () => {
    const encoded = encodeMz1500DisplayText('Theme: 01!', 12);
    // 'T'=0x14, 'H'=0x08, 'E'=0x05, 'M'=0x0D, 'E'=0x05, ':'=0x4F, ' '=0x00, '0'=0x20, '1'=0x21, '!'=0x61
    expect([...encoded]).toEqual([0x14, 0x08, 0x05, 0x0d, 0x05, 0x4f, 0x00, 0x20, 0x21, 0x61, 0x00, 0x00]);
  });

  it('builds a valid multi-song .qdf image and estimates code size accurately', () => {
    const songs = [
      loadCompiledSample('samples/01_quickstart/02_chord_and_bass_psg.mml'),
      loadCompiledSample('samples/03_by_purpose/03_bgm_loop_psg_chip.mml'),
      loadCompiledSample('samples/03_by_purpose/04_bgm_loop_fm_opm.mml'),
    ];

    const { image, build } = buildVfdPlayerQdf('MZ1500 COLLECTION', songs);
    expect(image.length).toBe(QdfImageSize);
    expect(build.totalBytes).toBeLessThanOrEqual(QdfPlayerMaxExecutableSize);
    expect(estimateVfdPlayerCodeBytes(songs.length)).toBe(build.codeBytes);
  });

  it('renders VFD studio screen, animates level meters, and handles key controls in Z80DriverMachine', () => {
    const songs = [
      loadCompiledSample('samples/01_quickstart/02_chord_and_bass_psg.mml'),
      loadCompiledSample('samples/03_by_purpose/03_bgm_loop_psg_chip.mml'),
      loadCompiledSample('samples/03_by_purpose/04_bgm_loop_fm_opm.mml'),
      loadCompiledSample('samples/03_by_purpose/02_jingle_fanfare.mml'),
    ];

    const { executableImage } = buildVfdPlayerExecutable(songs);
    const machine = bootVfdMachine(executableImage);

    // 起動時は停止状態 (STOPPED) で 1 曲目が選択され、無音・00:00 であること
    for (let f = 0; f < 10; f++) {
      machine.runFrame();
    }

    const row0 = decodeVramRow(machine.ram, 0);
    const row2 = decodeVramRow(machine.ram, 2);
    const row3 = decodeVramRow(machine.ram, 3);
    const row13 = decodeVramRow(machine.ram, 13);
    const row15 = decodeVramRow(machine.ram, 15);
    const row24 = decodeVramRow(machine.ram, 24);

    expect(machine.ram[0xd0da]).toBe(0x00);
    expect(machine.ram[0xd102]).toBe(0x00);

    expect(row0).toContain('MZ-1500 SOUND IDE PLAYER');
    expect(row0).toContain('(STOPPED)');
    expect(row2).toContain('TITLE: 02 CHORD AND BASS');
    expect(row2).toContain('BPM:');
    expect(row3).toContain('00:00');
    expect(row3).toContain('LOOP:ON');
    expect(row13).toContain('TRK:01/04');
    expect(row15).toContain('> 01. 02 CHORD AND BASS');
    expect(row24).toContain('SPC/CR:PLAY');
    expect(decodeVramRow(machine.ram, 5)).toContain('P1 --- ...........');
    // 選択中プレイリスト行 (Row 15) にハイライト属性 (0x71) が設定されていること
    expect(machine.ram[0xd800 + 15 * 40 + 3]).toBe(0x71);

    // 停止中に [DOWN] キー (strobe 7, bit 4) 押下で 2 曲目が選択され、停止状態のまま維持されること
    machine.setKeyPressed(7, 4, true);
    machine.runFrame();
    machine.setKeyPressed(7, 4, false);
    machine.runFrame();
    expect(decodeVramRow(machine.ram, 0)).toContain('(STOPPED)');
    expect(decodeVramRow(machine.ram, 13)).toContain('TRK:02/04');
    expect(decodeVramRow(machine.ram, 16)).toContain('> 02. STARLIGHT PATROL (PSG)');

    // [CR] キー (strobe 0, bit 0) で選択中の 2 曲目を再生開始すること
    machine.setKeyPressed(0, 0, true);
    machine.runFrame();
    machine.setKeyPressed(0, 0, false);
    for (let f = 0; f < 10; f++) {
      machine.runFrame();
    }
    expect(decodeVramRow(machine.ram, 0)).toContain('(PLAYING)');
    expect(decodeVramRow(machine.ram, 13)).toContain('TRK:02/04');

    // [1] キー (strobe 5, bit 7) で 1 曲目へジャンプして即再生し、P1 メーターが点灯すること
    machine.setKeyPressed(5, 7, true);
    machine.runFrame();
    machine.setKeyPressed(5, 7, false);
    for (let f = 0; f < 60; f++) {
      machine.runFrame();
    }
    expect(decodeVramRow(machine.ram, 13)).toContain('TRK:01/04');
    expect(decodeVramRow(machine.ram, 15)).toContain('> 01. 02 CHORD AND BASS');
    const row5 = decodeVramRow(machine.ram, 5);
    expect(row5).toMatch(/^P1 [A-G][#-]\d [#:.]+/);
    expect(row5).toContain('#');

    // [3] キー (strobe 5, bit 5) で 3 曲目へ直接ジャンプすること
    machine.setKeyPressed(5, 5, true);
    machine.runFrame();
    machine.setKeyPressed(5, 5, false);
    for (let f = 0; f < 10; f++) {
      machine.runFrame();
    }
    expect(decodeVramRow(machine.ram, 13)).toContain('TRK:03/04');
    expect(decodeVramRow(machine.ram, 17)).toContain('> 03.');

    // [SPACE] キー (strobe 6, bit 4) で一時停止し、再押下で再開すること
    machine.setKeyPressed(6, 4, true);
    machine.runFrame();
    machine.setKeyPressed(6, 4, false);
    machine.runFrame();
    expect(decodeVramRow(machine.ram, 0)).toContain('(PAUSED )');

    machine.setKeyPressed(6, 4, true);
    machine.runFrame();
    machine.setKeyPressed(6, 4, false);
    machine.runFrame();
    expect(decodeVramRow(machine.ram, 0)).toContain('(PLAYING)');

    // [L] キー (strobe 3, bit 4) で LOOP:ON <-> LOOP:OFF が切り替わること
    machine.setKeyPressed(3, 4, true);
    machine.runFrame();
    machine.setKeyPressed(3, 4, false);
    machine.runFrame();
    expect(decodeVramRow(machine.ram, 3)).toContain('LOOP:OFF');
  });

  it('rejects empty song list and oversized song payload', () => {
    expect(() => buildVfdPlayerExecutable([])).toThrow(/1 曲も選択されていません/);

    const huge = new Uint8Array(QdfPlayerMaxExecutableSize);
    expect(() =>
      buildVfdPlayerExecutable([
        { title: 'HUGE', composer: 'USER', musicData: huge, quarterFrames: 30 },
      ]),
    ).toThrow(/上限/);
  });
});
