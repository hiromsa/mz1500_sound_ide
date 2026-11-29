/**
 * SAMPLE MML (samples/ フォルダ) のデータ整合性テスト。
 *
 * - samples/ 配下の全 .mml がエラー / 警告なしでコンパイルできること
 * - 用途別・音源別 4 フォルダ構成と id / パスの一意性
 * - 全サンプルの作法規約 (BEEP 音量不可 / #OPM 連動 / ループ曲のトラック同期)
 */
import { describe, expect, it } from 'vitest';
import { ChipBank } from '../../core/chips/ChipBank';
import { MmlCompiler } from '../../core/mml/MmlCompiler';
import { MzsdSequencer } from '../../core/player/MzsdSequencer';
import { MzsdSong } from '../../core/player/MzsdSong';
import {
  SAMPLE_MML_FILES,
  findSampleFileById,
  findSampleFileByRelativePath,
} from '../sampleMmlSongs';

/** 永久ループ (L) を持つマルチトラック曲。 */
const LOOPING_SAMPLE_IDS: readonly string[] = [
  '01_quickstart/02_chord_and_bass_psg.mml',
  '02_by_sound_source/01_beep_melody_and_arpeggio.mml',
  '02_by_sound_source/02_dcsg_psg_expressions.mml',
  '02_by_sound_source/03_dcsg_noise_drums_and_sfx.mml',
  '02_by_sound_source/04_fm_ym2151_voices.mml',
  '03_by_purpose/03_bgm_loop_psg_chip.mml',
  '03_by_purpose/04_bgm_loop_fm_opm.mml',
  '04_techniques/04_work_tracks_sketch.mml',
];

describe('sampleMmlSongs', () => {
  it('samples/ フォルダから用途別・音源別の 4 フォルダ構成で読み込まれる', () => {
    const folders = [...new Set(SAMPLE_MML_FILES.map((file) => file.folderPath))];
    expect(folders).toEqual([
      '01_quickstart',
      '02_by_sound_source',
      '03_by_purpose',
      '04_techniques',
    ]);
    expect(SAMPLE_MML_FILES.length).toBe(15);
  });

  it('id と相対パスはユニークであり、各メタ情報が正しく生成されている', () => {
    const ids = SAMPLE_MML_FILES.map((file) => file.id);
    const relativePaths = SAMPLE_MML_FILES.map((file) => file.relativePath);

    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(relativePaths).size).toBe(relativePaths.length);

    for (const file of SAMPLE_MML_FILES) {
      expect(file.fileName.endsWith('.mml'), file.id).toBe(true);
      expect(file.content.length, file.id).toBeGreaterThan(0);
      expect(file.relativePath, file.id).toBe(`samples/${file.id}`);
      expect(file.id.startsWith(`${file.folderPath}/`), file.id).toBe(true);
    }
  });

  it('samples/ 配下はフォルダパス・ファイル名順にソートされている', () => {
    const sorted = [...SAMPLE_MML_FILES].sort(
      (a, b) =>
        a.folderPath.localeCompare(b.folderPath) || a.fileName.localeCompare(b.fileName),
    );

    expect(SAMPLE_MML_FILES).toEqual(sorted);
  });

  it('全サンプル MML がエラー・警告なしでコンパイル成功する', () => {
    for (const file of SAMPLE_MML_FILES) {
      const result = new MmlCompiler().compile(file.content);

      expect(
        result.diagnostics,
        `${file.id}: ${JSON.stringify(result.diagnostics)}`,
      ).toHaveLength(0);
      expect(result.success, file.id).toBe(true);
      expect(result.musicData, file.id).not.toBeNull();
      expect(result.totalFrames, file.id).toBeGreaterThan(0);
    }
  });

  it('検索ヘルパー (id / relativePath) が正しく動作する', () => {
    const first = SAMPLE_MML_FILES[0];

    expect(findSampleFileById(first.id)).toBe(first);
    expect(findSampleFileByRelativePath(first.relativePath)).toBe(first);
    expect(findSampleFileById('not-exist.mml')).toBeUndefined();
    expect(findSampleFileByRelativePath('samples/not_exist.mml')).toBeUndefined();
  });

  it('FM トラック (F1〜F8) の使用と #OPM ON の宣言が一致する', () => {
    for (const file of SAMPLE_MML_FILES) {
      const nonCommentLines = file.content
        .split('\n')
        .map((line) => line.replace(/;.*$/, '').trim())
        .join('\n');
      const usesFm = /(^|\n)\s*F[1-8]\b/.test(nonCommentLines);
      const declaresOpmOn = /^#OPM\s+ON\b/im.test(nonCommentLines);

      expect(usesFm, file.id).toBe(declaresOpmOn);
    }
  });

  it('BEEP トラック (B1) の行に音量コマンド (v / @VE) を書いていない', () => {
    for (const file of SAMPLE_MML_FILES) {
      const beepLines = file.content
        .split('\n')
        .map((line) => line.replace(/;.*$/, '').trim())
        .filter((line) => /^B1\b/.test(line));

      for (const line of beepLines) {
        expect(line, file.id).not.toMatch(/(^|\s)v\d+/);
        expect(line, file.id).not.toMatch(/@VE/i);
      }
    }
  });

  it('ループ BGM サンプルは全トラックで L を宣言し、曲長が同期している', () => {
    for (const id of LOOPING_SAMPLE_IDS) {
      const file = findSampleFileById(id);
      expect(file, id).toBeDefined();
      const result = new MmlCompiler().compile(file!.content);
      const data = result.musicData as Uint8Array;
      const song = MzsdSong.parse(data);
      const tableOffset = data[10] | (data[11] << 8);

      for (const track of result.tracks) {
        const slot = tableOffset + track.index * 4;
        const dataOffset = data[slot] | (data[slot + 1] << 8);
        const loopOffset = data[slot + 2] | (data[slot + 3] << 8);
        expect(loopOffset, `${id}: ${track.id} missing L`).toBe(dataOffset);
      }

      // [ ... ] ループ展開後の実演奏フレーム数を MzsdSequencer で実測して比較する
      const sequencer = new MzsdSequencer(song, new ChipBank(), false);
      const endFrames = new Map<number, number>();
      let frame = 0;
      while (!sequencer.isFinished && frame < 20000) {
        sequencer.tick();
        frame++;
        for (const track of result.tracks) {
          if (!endFrames.has(track.index) && sequencer.tracks[track.index].isEnded) {
            endFrames.set(track.index, frame);
          }
        }
      }

      const durations = result.tracks.map((track) => endFrames.get(track.index) ?? 0);
      const minFrames = Math.min(...durations);
      const maxFrames = Math.max(...durations);
      expect(minFrames, `${id}: unfinished track`).toBeGreaterThan(0);
      expect(maxFrames - minFrames, `${id}: track lengths ${durations.join(',')}`).toBeLessThanOrEqual(2);
    }
  });
});
