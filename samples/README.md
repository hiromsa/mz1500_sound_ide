# MZ-1500 Sound IDE サンプル MML ガイド

初心者の方でも「**作りたい用途**」や「**使いたい音源**」からすぐに学んで試せるサンプル MML 集です。
左の **SAMPLE MML** ツリーからファイルを選び、上部の **PLAY (Ctrl+Enter)** でそのまま試聴できます。

## フォルダ構成

### `01_quickstart/` — はじめての MML（最短入門）
| ファイル | 内容 | 学べるコマンド |
|---|---|---|
| `01_first_melody_psg.mml` | まずは 1 トラックで明るいメロディを鳴らす | `#TITLE`, `P1`, `t`, `o`, `l`, `v`, `c〜b`, `r`, `< >` |
| `02_chord_and_bass_psg.mml` | メロディ＋ハモリ＋ベース＋リズムの 4 パート構成 | `P1〜P4`, `N1`, `L`（永久ループ）, 音量バランス |
| `03_beep_chime.mml` | BEEP 音源 (`B1`) で起動音・チャイム・警報音を鳴らす | `B1`（1bit 矩形波、音量不可・ON/OFF 制御） |

### `02_by_sound_source/` — 音源別ガイド（BEEP / DCSG / FM）
| ファイル | 対象音源 | 学べる内容 |
|---|---|---|
| `01_beep_melody_and_arpeggio.mml` | **BEEP** (`B1`) | 高速アルペジオ疑似和音、`q` の歯切れ制御、`@PS` ピッチ効果 |
| `02_dcsg_psg_expressions.mml` | **DCSG 矩形波** (`P1〜P6`) | `@VE`（減衰・ループ `|`・余韻 `>`）、`D` コーラス効果、左右定位 (`P1-P3`左 / `P4-P6`右) |
| `03_dcsg_noise_drums_and_sfx.mml` | **DCSG ノイズ** (`N1, N2, P3, P6`) | `@WN0/1` ドラム（キック・スネア・ハイハット）、`@IN1/2` 音階連動ノイズ |
| `04_fm_ym2151_voices.mml` | **FM 音源** (`F1〜F8` / `#OPM ON`) | 4OP FM 音色 `@1〜@4`（E.Piano / Brass / Bass / Bell）、`@v0〜@v127`、`p` パンポット |

### `03_by_purpose/` — 用途別レシピ（作りたいものから逆引き）
| ファイル | 用途 | 使用音源 |
|---|---|---|
| `01_sfx_game_sounds.mml` | ゲーム効果音集（コイン・ジャンプ・レーザー・爆発・パワーアップ） | DCSG (`P1, N1`) + BEEP (`B1`) |
| `02_jingle_fanfare.mml` | ステージクリア／レベルアップのファンファーレ（1 回完結） | FM (`F1〜F4`) + DCSG (`P1, N1`) |
| `03_bgm_loop_psg_chip.mml` | 実機標準 9ch 構成のループ BGM（そのまま `.qdf` 書き出し可） | DCSG (`P1〜P6, N1`) + BEEP (`B1`) |
| `04_bgm_loop_fm_opm.mml` | 拡張 FM ボード搭載向けループ BGM（アーケード風フル編成） | FM (`F1〜F5`) + DCSG (`P1〜P4, N1`) |

### `04_techniques/` — MML テクニック集
| ファイル | 内容 | 学べる機能 |
|---|---|---|
| `01_tempo_rhythm_and_tuplet.mml` | 付点・タイ・連符・`q`/`@q`・`@t` でグルーヴを作る | `^`, `.`, `{ }n`, `q`, `@q`, `@t` |
| `02_pitch_sweep_and_vibrato.mml` | ビブラート (`@PE`)・スイープ (`@PS`)・デチューン (`D`) の使い分け | `@PE`, `@PS`, `D`（PSG / FM / BEEP） |
| `03_octave_reverse_and_transpose.mml` | `#OCTAVE REVERSE` と `K`（半音移調）によるサビ転調 | `#OCTAVE REVERSE`, `K` |
| `04_work_tracks_sketch.mml` | 作業トラック (`W1, W2`) にボツ案やメモを残して編曲する | `W1〜W99`（実機出力から自動スキップ） |
