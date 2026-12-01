export type ManualCategoryId =
  | 'all'
  | 'quickstart'
  | 'tracks'
  | 'commands'
  | 'macros'
  | 'examples';

export interface ManualCategoryMeta {
  id: ManualCategoryId;
  label: string;
}

export interface ManualCommandEntry {
  command: string;
  name: string;
  syntax: string;
  target: string;
  summary: string;
  example?: string;
}

export interface ManualCommandGroup {
  id: string;
  title: string;
  entries: readonly ManualCommandEntry[];
}

export interface ManualMacroDoc {
  id: string;
  title: string;
  badge: string;
  summary: string;
  points: readonly string[];
  example: string;
}

export interface ManualExampleSong {
  id: string;
  title: string;
  description: string;
  code: string;
}

export interface ManualShortcutItem {
  keys: string;
  action: string;
  detail: string;
}

export const MANUAL_CATEGORIES: readonly ManualCategoryMeta[] = [
  { id: 'all', label: 'すべて' },
  { id: 'quickstart', label: '使い方・操作' },
  { id: 'tracks', label: 'トラック・音源' },
  { id: 'commands', label: 'MMLコマンド' },
  { id: 'macros', label: 'マクロ定義' },
  { id: 'examples', label: '実例サンプル' },
];

export const MANUAL_QUICKSTART_STEPS: readonly {
  step: number;
  title: string;
  detail: string;
}[] = [
  {
    step: 1,
    title: 'MMLを書く / サンプルを開く',
    detail:
      '左の「ファイル一覧」にある「サンプル MML」から曲を開いて中身を確認できます。PC上のフォルダを開くときは「フォルダを開く...」を押してください。',
  },
  {
    step: 2,
    title: '再生して確認する',
    detail:
      'エディタ上部の「PLAY」(Ctrl+Enter) で全体再生、「カーソルから」(Alt+Enter) や「選択範囲」(Ctrl+Shift+Enter) で部分試聴ができます。下の「鍵盤」で Ctrl を押しながらクリックすると音符を直接入力できます。',
  },
  {
    step: 3,
    title: '音色・エンベロープを作る',
    detail:
      '「音量ENV」「ピッチENV」「スイープ」「FM音色」タブで波形や音色を編集し、右上の「▶ MMLに反映」を押すとソース内の定義へ自動で書き込まれます。MML上の @VE1 等にカーソルを置くと該当タブへ自動追従します。',
  },
  {
    step: 4,
    title: '実機ディスク・動画・MIDI連携',
    detail:
      '上部ヘッダーの「QDF出力 (.qdf)」で実機MZ-1500用プレイヤー入りQuickDiskイメージ、「動画出力 (.mp4)」でピアノロール付き動画を作成できます。「MIDI取込」から .mid の変換も可能です。',
  },
];

export const MANUAL_SHORTCUTS: readonly ManualShortcutItem[] = [
  { keys: 'Ctrl + Enter', action: '全体再生 / 停止', detail: 'MMLをコンパイルして曲全体を再生または停止します。' },
  { keys: 'Alt + Enter', action: 'カーソルから再生', detail: 'カーソル直前までの音色・テンポ等を引き継いで現在位置から試聴します。' },
  { keys: 'Ctrl + Shift + Enter', action: '選択範囲のみ再生', detail: 'ドラッグで選択したフレーズだけを試聴します。' },
  { keys: 'Ctrl + 鍵盤クリック', action: '音符をMMLへ挿入', detail: 'トラック行にカーソルがあるとき、鍵盤で弾いた音符を現在オクターブ相対付きで挿入します。' },
  { keys: 'Shift + クリック (ENVグラフ)', action: '直線描画', detail: 'エンベロープエディタで前回編集したステップからクリック位置まで直線で結びます。' },
  { keys: 'ホイール / Ctrl + ホイール', action: '値微調整 / 拡大縮小', detail: 'エンベロープグラフ上でホイールすると ±1 微調整、Ctrl+ホイールでタイムライン拡大縮小。' },
  { keys: 'Space + ドラッグ (ENVグラフ)', action: '横スクロール', detail: '長いエンベロープ編集時に左右へキャンバスを移動します。' },
  { keys: 'Shift + Alt + F / 右クリック', action: 'MMLフォーマット', detail: '選択範囲またはMML全体の空白・インデント・FM音色の列揃えを自動整形します。' },
  { keys: 'Ctrl + / / 右クリック', action: 'コメントアウト / 解除', detail: '選択範囲または現在行に `; ` コメントを付与・解除します。' },
  { keys: 'Ctrl + S', action: 'ファイル保存', detail: '編集中の MML ファイルを保存します（ローカルフォルダ連携時はディスクへ書き込み）。' },
];

export interface ManualTrackInfo {
  track: string;
  chip: string;
  channels: string;
  features: string;
}

export const MANUAL_TRACKS: readonly ManualTrackInfo[] = [
  {
    track: 'P1, P2, P3, N1',
    chip: 'DCSG 1 (SN76489 / 標準)',
    channels: '4ch',
    features: '矩形波 3ch (P1〜P3) + ノイズ 1ch (N1)。実機配線は左寄りで出力。P3 は @IN でノイズ連動可。',
  },
  {
    track: 'P4, P5, P6, N2',
    chip: 'DCSG 2 (SN76489 / 標準)',
    channels: '4ch',
    features: '矩形波 3ch (P4〜P6) + ノイズ 1ch (N2)。実機配線は右寄りで出力。P6 は @IN でノイズ連動可。',
  },
  {
    track: 'B1',
    chip: '8253 PIT (BEEP / 標準)',
    channels: '1ch',
    features: '1bit パルス矩形波。音階演奏やピッチ変調 (@PE/@PS/D) は可、音量制御 (v/@VE) はハード上不可。',
  },
  {
    track: 'F1 〜 F8',
    chip: 'YM2151 OPM (拡張 ACZ-8BS1MZ)',
    channels: '8ch',
    features: '4オペレータ FM音源 8ch。「曲設定」タブまたは #OPM ON で有効化。@ / @v / p が使用可能。',
  },
  {
    track: 'W1 〜 W99',
    chip: '作業用トラック (実機外)',
    channels: '任意',
    features: 'PSG 互換文法のメモ・退避領域。MIDI取込の溢れ素材保持用で、演奏やQDF出力時は自動スキップ。',
  },
];

export const MANUAL_COMMAND_GROUPS: readonly ManualCommandGroup[] = [
  {
    id: 'directives',
    title: 'ヘッダーディレクティブ (# から始める曲全体設定)',
    entries: [
      {
        command: '#TITLE',
        name: '曲タイトル',
        syntax: '#TITLE "曲名"',
        target: '曲全体',
        summary: '楽曲タイトルを設定します。「曲設定」タブとも連動します。',
        example: '#TITLE "Theme of MZ-1500"',
      },
      {
        command: '#COMPOSER',
        name: '作曲者名',
        syntax: '#COMPOSER "名前"',
        target: '曲全体',
        summary: '作曲者・編曲者名を設定します。',
        example: '#COMPOSER "User"',
      },
      {
        command: '#OCTAVE',
        name: 'オクターブ上下記号の向き',
        syntax: '#OCTAVE NORMAL / REVERSE',
        target: '全トラック',
        summary: 'NORMAL: 上がる ">" ／ 下がる "<"（初期値）。REVERSE: 上がる "<" ／ 下がる ">"。',
        example: '#OCTAVE REVERSE',
      },
      {
        command: '#OPM / #FM',
        name: 'FM音源ボード有効化',
        syntax: '#OPM ON / OFF',
        target: 'F1〜F8',
        summary: '拡張 YM2151 (ACZ-8BS1MZ) を使う場合に ON を指定します（初期値 OFF）。',
        example: '#OPM ON',
      },
    ],
  },
  {
    id: 'notes',
    title: '音符・休符・連符・ゲートタイム',
    entries: [
      {
        command: 'c d e f g a b',
        name: '音符 (ド〜シ)',
        syntax: 'c4, d+8, f-8.',
        target: '全音源',
        summary: '+ / # で半音上げ、- で半音下げ。後ろの数字が音長（省略時は l の値）、. で付点。',
        example: 'P1 o4 l8 c d e f+ g4.',
      },
      {
        command: 'r',
        name: '休符',
        syntax: 'r4, r16, r8.',
        target: '全音源',
        summary: '指定した長さだけ発音を休止します。数字省略時は l の値。',
        example: 'P1 c8 r8 e8 r8 g4',
      },
      {
        command: '^',
        name: 'タイ (音長連結)',
        syntax: 'c4^8',
        target: '全音源',
        summary: '直前の音符を発音したまま後ろの長さ分だけ伸ばします。',
        example: 'P1 c2^4 d4',
      },
      {
        command: '{ } n',
        name: '連符',
        syntax: '{cde}4',
        target: '全音源',
        summary: '中括弧内の音符を指定長 n の枠内で均等に割り振って演奏します（3連符など）。',
        example: 'P1 {c d e}4 {g a g}4',
      },
      {
        command: 'q',
        name: 'クオンタイズ (1〜8)',
        syntax: 'q1 〜 q8',
        target: '全音源',
        summary: '発音長比率を指定します（初期値 q7）。q8 で隙間なく繋ぐスラー/レガートになります。',
        example: 'P1 q6 c8 d8 q8 e8 f8',
      },
      {
        command: '@q',
        name: 'フレームゲートカット',
        syntax: '@q0 〜 @q255',
        target: '全音源',
        summary: '音符末尾から指定フレーム数（1/60秒単位）だけ強制消音し、スタッカートや歯切れを作ります。',
        example: 'P1 @q2 l8 c c e e',
      },
    ],
  },
  {
    id: 'pitch',
    title: 'オクターブ・移調・テンポ・デチューン',
    entries: [
      {
        command: 'o',
        name: 'オクターブ絶対指定',
        syntax: 'o1 〜 o8',
        target: '全音源',
        summary: '基準オクターブを設定します（標準は o4、DCSGの実用音域は o2〜o7 付近）。',
        example: 'P1 o4 c d e f o5 c',
      },
      {
        command: '< / >',
        name: 'オクターブ相対移動',
        syntax: '<  /  >',
        target: '全音源',
        summary: '1オクターブ上下します。NORMAL では > で上・< で下、#OCTAVE REVERSE では逆です。',
        example: 'P1 o4 c > c < c',
      },
      {
        command: 'l',
        name: 'デフォルト音長',
        syntax: 'l1 〜 l64',
        target: '全音源',
        summary: '音符の後ろで長さを省略したときの標準音長を指定します（l4=4分、l8=8分）。',
        example: 'P1 l8 c d e f l4 g g',
      },
      {
        command: 't',
        name: 'テンポ (BPM)',
        syntax: 't30 〜 t300',
        target: '全音源',
        summary: '1分間あたりの四分音符数 (BPM) で演奏速度を指定します。',
        example: 'P1 t140 l8 c d e f g4',
      },
      {
        command: '@t',
        name: 'フレーム精度テンポ',
        syntax: '@t<音符>,<フレーム数>',
        target: '全音源',
        summary: '指定した基準音符を 1/60秒何フレームで鳴らすかを直接指定します（例: @t1,86）。',
        example: 'P1 @t4,24 l8 c d e f',
      },
      {
        command: 'K',
        name: 'キートランスポーズ (半音移調)',
        syntax: 'K-12 〜 K12',
        target: '全音源',
        summary: '以降の全音符を半音単位で移調します。K0 で解除。大文字 K が必須です。',
        example: 'P1 o4 c d e K2 c d e K0',
      },
      {
        command: 'D',
        name: 'デチューン',
        syntax: 'D-64 〜 D64',
        target: 'FM / PSG / BEEP',
        summary: 'レジスタ差分値でピッチを微調整します。2パートユニゾン時の厚みやコーラス効果に有効（D0解除）。',
        example: 'P1 o4 l4 c4 P2 o4 D2 c4',
      },
    ],
  },
  {
    id: 'volume_tone',
    title: '音量・音色・定位・ノイズ',
    entries: [
      {
        command: 'v',
        name: '音量 (0〜15)',
        syntax: 'v0 〜 v15',
        target: 'FM / PSG / Noise',
        summary: '16段階の音量（v0=無音, v15=最大）。BEEP (B1) では無効。',
        example: 'P1 v15 c4 v10 c4 v6 c4',
      },
      {
        command: '@v',
        name: 'FM精密音量 (0〜127)',
        syntax: '@v0 〜 @v127',
        target: 'FM専用 (F1〜F8)',
        summary: 'FM専用の128段階音量（@v127=音色最大）。v より細かい抑揚付けに便利です。',
        example: 'F1 @1 @v120 c4 @v90 c4',
      },
      {
        command: '@ / @FM',
        name: 'FM音色切替',
        syntax: '@1 / @FM1',
        target: 'FM専用 (F1〜F8)',
        summary: '@N = { ... } で定義した FM 音色マクロを呼び出します。',
        example: 'F1 @1 @v115 o4 c e g',
      },
      {
        command: 'p',
        name: 'FMステレオ定位',
        syntax: 'p0 / p1 / p2 / p3',
        target: 'FM専用 (F1〜F8)',
        summary: 'p0=無音 / p1=左 / p2=右 / p3=中央 (初期値)。',
        example: 'F1 p1 c4 p2 e4 p3 g4',
      },
      {
        command: '@VE',
        name: '音量エンベロープ適用',
        syntax: '@VE1 (@VE0で解除)',
        target: 'PSG / Noise',
        summary: '@VEN = { ... } で定義した音量変化カーブを適用します。',
        example: 'P1 @VE1 l8 c e g > c',
      },
      {
        command: '@PE / @PS',
        name: 'ピッチ変調 / スイープ適用',
        syntax: '@PE1 / @PS1 (0で解除)',
        target: 'FM / PSG / BEEP',
        summary: 'ビブラート等のピッチエンベロープ (@PE) や効果音用スイープ (@PS) を適用します。',
        example: 'P1 @VE1 @PE1 c2 @PE0 c4',
      },
      {
        command: '@WN',
        name: 'ノイズ波形選択',
        syntax: '@WN0 / @WN1',
        target: 'Noise専用 (N1, N2)',
        summary: '@WN0=周期ノイズ (金属音), @WN1=ホワイトノイズ (スネア・爆発・初期値)。音符 c/e/g で3段階レート。',
        example: 'N1 v14 @WN1 l16 g r e r c8',
      },
      {
        command: '@IN',
        name: 'トーン3連動ノイズ統合',
        syntax: '@IN0 / @IN1 / @IN2',
        target: 'P3 / P6 専用',
        summary: 'P3/P6の音程に追従してノイズを鳴らします（@IN1=周期、@IN2=ホワイト、@IN0=解除）。豊かなベース音や音階付きノイズが作れます。',
        example: 'P3 o3 @IN2 @VE1 l8 c d e g',
      },
    ],
  },
  {
    id: 'flow',
    title: 'ループ・繰り返し・コメント',
    entries: [
      {
        command: '[ ] n',
        name: '部分繰り返し',
        syntax: '[フレーズ]回数',
        target: '全音源',
        summary: '括弧内を指定回数繰り返します（回数省略で2回）。二重以上の入れ子にも対応。',
        example: 'P1 [[c d]2 e g]2',
      },
      {
        command: 'L',
        name: '永久ループ開始位置',
        syntax: 'L',
        target: '全音源',
        summary: '曲の終端まで演奏したあと、この L の位置へ戻ってループ再生します。',
        example: 'P1 c4 d4 L e4 f4 g2',
      },
      {
        command: '; / // / /* */',
        name: 'コメント',
        syntax: '; メモ  /  /* 囲み */',
        target: '全音源',
        summary: '演奏に影響しないメモを記述できます。',
        example: '; メロディパート\nP1 o5 c e g',
      },
    ],
  },
];

export const MANUAL_MACROS: readonly ManualMacroDoc[] = [
  {
    id: 've',
    title: '音量エンベロープ定義 (@VE)',
    badge: 'PSG / Noise (値: 0〜15)',
    summary: '1/60秒（1フレーム）ごとの音量を並べます。同じ値の連続は `15x4` のように省略可能です。',
    points: [
      '`|` マーカー: 末尾（または `>` 手前）に達したとき、この位置へ戻ってループします。',
      '`>` マーカー: キーオフ（ゲート終端・休符）時に 1 回だけ再生されるリリース（余韻）区間です。',
      '`|` なしで `>` のみ指定すると、キーオフまで `>` の直前の音量でホールド（持続）します。',
    ],
    example: `@VE1 = {\n  /* NAME: サステイン付きリード */\n  15, 14, 13, |, 12, 11, >, 8, 5, 2, 0\n}`,
  },
  {
    id: 'pe',
    title: 'ピッチエンベロープ定義 (@PE / @EP)',
    badge: 'FM / PSG / BEEP (差分値)',
    summary: '1フレームごとに加算されるレジスタ差分値を並べます（正=上昇、負=下降）。',
    points: [
      'ビブラートやトリル、ポルタメント風の立ち上がりを作成できます。',
      '`|` でループ位置を指定できます（リリース `>` は @VE 専用のため非対応）。',
      '解除したい場所では `@PE0` または `@PE255` を指定します。',
    ],
    example: `@PE1 = {\n  /* NAME: 遅れビブラート */\n  0x12, |, 0, 2, 4, 2, 0, -2, -4, -2\n}`,
  },
  {
    id: 'ps',
    title: 'ピッチスイープ定義 (@PS)',
    badge: 'FM / PSG / BEEP (差分値)',
    summary: 'レーザー音や急上昇・下降ベンドなど、一方向の連続的なピッチ変化を作るマクロです。',
    points: [
      '「スイープ」タブのジェネレーターで角度や変化量をスライダー設定し、`▶ MMLに反映` すると簡単に作れます。',
      '`@PE` と演奏上の変調枠を共有するため、トラック内で後から指定した方が有効になります。',
    ],
    example: `@PS1 = {\n  /* NAME: レーザー下降 */\n  0, -10, -25, -50, -85, -130, -185, -250\n}`,
  },
  {
    id: 'fm',
    title: 'FM音色マクロ定義 (@N / @FMN)',
    badge: 'YM2151 (46パラメータ)',
    summary: '先頭に ALG, FB（2個）、続いて OP1〜OP4 各 11 パラメータを記述します。',
    points: [
      '各 OP の並び順: AR, D1R, D2R, RR, D1L, TL, KS, MUL, DT1, DT2, AME',
      '「FM音色」タブで視覚的に作成・試聴（.wav推定も可能）して「▶ MMLに反映」するのが最も確実です。',
    ],
    example: `@1 = {\n  /* NAME: E.PIANO 1 */\n  /* ALG, FB */\n  4, 6,\n  /* AR, D1R, D2R, RR, D1L, TL, KS, MUL, DT1, DT2, AME */\n  31, 12, 0, 15, 3, 24, 0, 1, 0, 0, 0,\n  31, 18, 0, 12, 5, 18, 0, 2, 3, 0, 0,\n  31, 10, 0, 15, 2, 30, 0, 1, 0, 0, 0,\n  31,  8, 0,  8, 4,  0, 0, 1, 0, 0, 0\n}`,
  },
];

export const MANUAL_EXAMPLES: readonly ManualExampleSong[] = [
  {
    id: 'basic_9ch',
    title: '基本のレトロ 3パート + ドラム (標準 9ch)',
    description: 'P1(メロディ) / P4(ハモり) / P2(ベース) / N1(簡易ドラム) の基本構成。そのままコピーして動きます。',
    code: `#TITLE "Quick Start Retro"\n#COMPOSER "User"\n#OCTAVE NORMAL\n\n@VE1 = { 15, 14, 13, |, 12, 11, >, 7, 3, 0 }\n@VE2 = { 15, 13, 10, 7, 4, 2, 0 }\n@VE3 = { 15, 10, 5, 2, 0 }\n@PE1 = { 0x10, |, 0, 2, 3, 2, 0, -2, -3, -2 }\n\nP1 t132 l8 o5 @VE1 @PE1 L c4 e4 g4 > c4 < b4 g4 e2\nP4 t132 l8 o4 @VE1       L g4 > c4 e4 g4 g4 e4 c2\nP2 t132 l8 o3 @VE2       L c r c r g r g r f r f r c r c r\nN1 t132 l8 @WN1 @VE3     L c r g r c r g r c r g r c16 c16 g r`,
  },
  {
    id: 'fm_blend',
    title: '拡張 FM音源 + DCSG アンサンブル (#OPM ON)',
    description: '#OPM ON を入れて FM 音色 (@1) と @v115 を使った 17ch 構成の例です。',
    code: `#TITLE "FM + DCSG Blend"\n#COMPOSER "User"\n#OPM ON\n\n@1 = {\n  /* NAME: FM LEAD */\n  4, 5,\n  31, 10, 0,  8, 2, 22, 0, 1, 0, 0, 0,\n  31,  8, 0,  6, 2,  0, 0, 1, 0, 0, 0,\n  31, 12, 0,  8, 3, 26, 0, 2, 3, 0, 0,\n  31,  6, 0,  6, 2,  0, 0, 1, 0, 0, 0\n}\n@VE1 = { 14, 12, 9, 6, 3, 0 }\n\nF1 t128 l8 o4 @1 @v115 p3 L c d e g > c4 < g4 e1\nP1 t128 l8 o3 @VE1          L c r g r c r g r c r g r c4 r4`,
  },
];

/**
 * 検索キーワードに一致するコマンドグループを抽出する。
 */
export function filterManualCommandGroups(
  query: string,
): readonly ManualCommandGroup[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return MANUAL_COMMAND_GROUPS;

  return MANUAL_COMMAND_GROUPS.map((group) => {
    const groupTitleMatched = group.title.toLowerCase().includes(normalized);
    if (groupTitleMatched) return group;
    const matchedEntries = group.entries.filter((entry) =>
      [entry.command, entry.name, entry.syntax, entry.target, entry.summary, entry.example ?? '']
        .join(' ')
        .toLowerCase()
        .includes(normalized),
    );
    return {
      ...group,
      entries: matchedEntries,
    };
  }).filter((group) => group.entries.length > 0);
}
