# MP4 動画エクスポート仕様 (横スクロールピアノロール)

アクティブなエディタタブの MML 曲を、ブラウザ内のみで「クールな横スクロールピアノロール＋48kHz 実機チップ合成音声」付きの MP4 動画ファイルへ書き出す機能の仕様。

## 1. 設計方針

- **純 Web 実装 (Zero WASM)**: [WebCodecs API](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) (`VideoEncoder` / `AudioEncoder`) と MIT ライセンスの純 TypeScript/JS パッケージ `mp4-muxer` のみを使用する。
- **論理・描画分離**:
  - タイムライン解析・音声レンダリング: `src/core/export/PianoRollTimelineBuilder.ts`
  - Canvas 2D ビジュアルレンダラ: `src/core/export/PianoRollCanvasRenderer.ts`
  - WebCodecs + MP4 多重化: `src/core/export/Mp4VideoExporter.ts`
  - UI モーダル: `src/view/Mp4ExportModal.tsx`

## 2. タイムライン & 音声シミュレーション仕様 (`PianoRollTimelineBuilder`)

1. `MmlCompiler` でアクティブ MML をコンパイルし、`#TITLE` / `#COMPOSER` / 初期 BPM を抽出する。
2. `AudioFrameMixer` (`48,000 Hz` ステレオ, `60 Hz` フレーム単位 = 800 sample/frame) と `MzsdSequencer` により 1 フレームずつ決定論的にオフライン演奏を行う。
3. 各フレームで以下を抽出する:
   - インターリーブ済みステレオ PCM (`Float32Array`, リードイン・フェードアウト・アウトロ込み)
   - `TrackSequencer` の `attackSequence` / `currentMidiNote` / `isNoteOn` に基づくノートイベント配列 (`c8 c8` のような連続同音も別バーとして分離)
   - 17ch VU レベル (`trackLevels`) および 96 点ダウンサンプル波形 (`waveform`)
4. **ループ・フェード制御**:
   - `L` (全体ループ) あり: 指定周回数 (`1〜4` 周) 完了後にコサインカーブでスムーズにフェードアウトする。
   - `L` なし: 全トラック終了後、余韻アウトロを付与して完了する。

## 3. 横スクロールピアノロール描画仕様 (`PianoRollCanvasRenderer`)

基準座標 `1280×720` でレイアウトし、`720p` / `1080p` へベクター・スケーリング描画する。

- **上部スタジオヘッダー**: `MZ-1500 STUDIO` バッジ、`#TITLE` / `#COMPOSER` / `BPM`、稼働チップインジケータ (`PSG1` / `PSG2` / `BEEP` / `YM2151`)、タイムコード、上部進行バー。
- **左鍵盤 + 右→左横スクロールロール**:
  - 音域に応じて自動パディングした垂直ピアノ鍵盤 (発音中キーが対応チップ色で点灯)。
  - 縦のレーザー・プレイヘッドに向かって音符バーが右から左へスクロールし、通過時は鍵盤側へフェードアウト。
  - チップ別ネオン配色: `PSG1` (シアン), `PSG2` (アズールブルー), `YM2151` (マゼンタ), `BEEP` (アンバー), `NOISE` (エメラルド＋斜線アクセント)。
  - ヒット瞬間はフレーム数から決定論的に計算した発光フレアとパーティクルスパークを描画 (シークしても同一表現)。
- **下部テレメトリドック**:
  - 左: リアルタイム・マスターオシロスコープ波形 (CRT グラティキュール付き)
  - 右: 17ch VFD セグメントレベルメーター (`P1..P3, N1, P4..P6, N2, B1, F1..F8`)

## 4. MP4 エンコード契約 (`Mp4VideoExporter`)

- Video: H.264 (`avc1.64002a` 等をプローブし最初に対応したプロファイルを使用)、`1280×720` または `1920×1080`、`60fps` / `30fps`。
- Audio: AAC (`mp4a.40.2`), `48,000 Hz`, Stereo。
- `probeMp4ExportSupport` によりモーダル表示時に対応状況を確認し、非対応ブラウザでは分かりやすくエラー表示を行う。
- エンコード中はバックプレッシャ制御と UI スレッドへの制御返却を行い、プログレス表示および `AbortController` による即時キャンセルに対応する。
