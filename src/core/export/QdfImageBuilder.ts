/**
 * MZ-1500 QuickDisk (.qdf) イメージを生成するビルダ。
 * 実機エミュレータでの起動実績がある C# 版 (mz1500_sound_driver / QdcImageBuilder.
 * BuildStandardExecutable) の契約を 1:1 で移植したものである。
 *
 * イメージ構造 (全 81,936 バイト固定、未使用領域は 0 埋め):
 *   "-QD format-" + 0xFF x5 → GAP (0x12DA) → SYNC x9 → Information Block
 *   → SYNC x6 → GAP (2795) → SYNC x9 → Header Block → SYNC x6 → GAP (255) → SYNC x10 → Data Block → SYNC x5 → 0 埋め
 * - Information Block (ディレクトリ): A5h + ブロック総数 (2 = ヘッダ + データ)
 * - Header Block: FileType = 01h (Object)、Data Size = 0xBE00、
 *   Load Addr = Exec Addr = 0x1200 (MzSD ドライバのロードアドレス)
 * - Data Block: タイプ 05h、ドライバ + MZSD データを 0xBE04 バイトまで 0 パディング
 * - 各ブロックには CRC-16/ARC (多項式 0xA001 反射、初期値 0) を付与する
 * - SYNC 数 / GAP 長 / ブロック位置は実機 QDF ダンプ (MARIO / PAC-MAN / GALAGA) と
 *   1 バイト単位で一致させており、MZ-1500 実機 IPL のブロック探索と整合する
 */

/** .qdf イメージの固定サイズ (バイト)。 */
export const QdfImageSize = 0x14010;

/** データブロックの宣言サイズ (C# 版互換の固定値)。 */
export const QdfDataBlockSize = 0xbe00;

/** ドライバ (MZSD) のロード / 実行アドレス。 */
const LoadAddress = 0x1200;

/** ファイル名フィールドの文字数 (0x0D 終端を除く)。 */
const FileNameLength = 16;

/**
 * CRC-16/ARC を計算する (多項式 0xA001 反射、初期値 0、出力 XOR なし)。
 * 適用範囲は各ブロックの A5h マーカからデータ末尾まで。
 */
export function crc16Arc(bytes: readonly number[] | Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >> 1) ^ 0xa001 : crc >> 1;
    }
  }

  return crc;
}

/** QD ブロック / イメージを組み立てるバッファ。 */
class QdfBlockBuilder {
  private readonly data: number[] = [];

  get length(): number {
    return this.data.length;
  }

  appendByte(value: number): void {
    this.data.push(value & 0xff);
  }

  appendBytes(values: Uint8Array): void {
    for (const value of values) {
      this.data.push(value);
    }
  }

  appendUShortLE(value: number): void {
    this.appendByte(value);
    this.appendByte(value >> 8);
  }

  /** targetLength に達するまで fillByte を追加する (既に超えている場合は何もしない)。 */
  appendFillByteToLength(fillByte: number, targetLength: number): void {
    while (this.data.length < targetLength) {
      this.data.push(fillByte);
    }
  }

  /** 指定バイト数の fillByte を追加する (C# 版の for ループ相当)。 */
  appendFillByte(fillByte: number, count: number): void {
    for (let i = 0; i < count; i++) {
      this.data.push(fillByte);
    }
  }

  /** ブロック内容 (A5h マーカからデータ末尾まで) の CRC-16/ARC。 */
  crc16(): number {
    return crc16Arc(this.data);
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.data);
  }
}

function appendAscii(target: QdfBlockBuilder, text: string): void {
  for (const ch of text) {
    target.appendByte(ch.charCodeAt(0));
  }
}

/** SYNC (16h) を指定数追加する (実機 QDF ダンプ準拠: 各ブロックの SYNC 数は可変)。 */
function appendSync(target: QdfBlockBuilder, count: number): void {
  for (let i = 0; i < count; i++) {
    target.appendByte(0x16);
  }
}

/** ブロック本体 + CRC (LE 2 バイト) を書き込む。 */
function appendBlockWithCrc(target: QdfBlockBuilder, block: QdfBlockBuilder): void {
  target.appendBytes(block.toUint8Array());
  const crc = block.crc16();
  target.appendByte(crc);
  target.appendByte(crc >> 8);
}

/**
 * ASCII コードを MZ-1500 ディスプレイコード (キャラクタセット 0) へ変換する。
 * MZ-1500 のテキスト VRAM は ASCII と無関係なディスプレイコード体系のため、
 * QDF ヘッダのファイル名を IPL のロード表示に出すには、**この変換済みの値**を
 * ヘッダに記録する必要がある (実測: "PSG OCT" → 10 13 07 00 0F 03 14、
 * "MARIO SPECIAL" → 0D 01 12 09 0F 00 13 10 05 03 09 01 0C)。
 * 変換できない記号は空白 (0x00) 扱いとする。
 */
export function asciiToDisplayCode(code: number): number {
  if (code === 0x20) {
    return 0x00; // 空白
  }

  if (code >= 0x30 && code <= 0x39) {
    return 0x20 + (code - 0x30); // '0'-'9'
  }

  if (code >= 0x41 && code <= 0x5a) {
    return 0x01 + (code - 0x41); // 'A'-'Z'
  }

  if (code >= 0x61 && code <= 0x7a) {
    return 0x01 + (code - 0x61); // 'a'-'z' → セット 0 大文字 'A'-'Z'
  }

  // 記号のディスプレイコード対応は実測データが限られるため、
  // 確定していない記号は空白扱いとする (将来 display.html の対応表で拡張)。
  return 0x00;
}

/** QD のファイル名 (ASCII 大文字 16 文字 + 0x20 埋め + 0x0D 終端 = 17 バイト) に正規化して追加する。
 *  MZ-1500 実機 IPL の "IPL is loading ..." 表示は小文字に非対応のため大文字へ正規化する。 */
function appendFileName(target: QdfBlockBuilder, fileName: string): void {
  const normalized = [...fileName]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 0x61 && code <= 0x7a) {
        return ch.toUpperCase();
      }
      return code >= 0x20 && code <= 0x7e ? ch : '?';
    })
    .join('')
    .slice(0, FileNameLength);

  appendAscii(target, normalized);
  for (let i = normalized.length; i < FileNameLength; i++) {
    target.appendByte(0x20);
  }
  target.appendByte(0x0d);
}

/**
 * 機械語イメージ (ドライバ + MZSD データ) から .qdf イメージを生成する。
 * fileName は QD のファイル名として使われ、ASCII 以外の文字は '?' に置換される。
 */
export function buildQuickDiskImage(fileName: string, executableData: Uint8Array): Uint8Array {
  if (executableData.length > QdfDataBlockSize) {
    throw new Error(
      `ドライバ + MZSD データ (${executableData.length} バイト) が ` +
        `QD データブロックの上限 (${QdfDataBlockSize} バイト) を超えています。`,
    );
  }

  const image = new QdfBlockBuilder();

  // 先頭 16 バイト: "-QD format-" + 0xFF x5
  appendAscii(image, '-QD format-');
  image.appendFillByte(0xff, 5);

  // メディア先頭の GAP (実機ダンプ準拠: 0x0010-0x12E9 まで 0x00)
  image.appendFillByte(0, 0x12da);

  // Information Block (ディレクトリ): 実機ダンプ準拠の SYNC x9 → A5 count CRC L CRC H
  // (位置: 0x12F3、SYNC x9 は 0x12EA-0x12F2)
  appendSync(image, 9);
  {
    const infoBlock = new QdfBlockBuilder();
    infoBlock.appendByte(0xa5);
    infoBlock.appendByte(2);
    appendBlockWithCrc(image, infoBlock);
  }

  // BLOCK-FILE 直後: SYNC x6 (0x12F7-0x12FC) → GAP 0x00 x2795 (0x12FD-0x1DE7) → SYNC x9 (0x1DE8-0x1DF0)
  appendSync(image, 6);
  image.appendFillByte(0, 2795);
  appendSync(image, 9);

  // Header Block (インフォメーションブロック、0x1DF1 配置)
  {
    const headerBlock = new QdfBlockBuilder();
    headerBlock.appendByte(0xa5); // データ開始マーカ
    headerBlock.appendByte(0x00); // ブロック属性 (ヘッダ)
    headerBlock.appendByte(0x40); // サイズ下位 (64 バイト)
    headerBlock.appendByte(0x00); // サイズ上位
    headerBlock.appendByte(0x01); // FileType: Object (機械語)
    appendFileName(headerBlock, fileName);
    headerBlock.appendByte(0x00); // LOCK
    headerBlock.appendByte(0x00); // SECRET
    headerBlock.appendUShortLE(QdfDataBlockSize); // Data Size
    headerBlock.appendUShortLE(LoadAddress); // Load Addr
    headerBlock.appendUShortLE(LoadAddress); // Exec Addr
    headerBlock.appendFillByteToLength(0, 0x44); // ヘッダブロックは 0x44 バイト固定
    appendBlockWithCrc(image, headerBlock);
  }

  // ヘッダブロック後: SYNC x6 (0x1E37-0x1E3C) → GAP 0x00 x255 (0x1E3D-0x1F3B) → SYNC x10 (0x1F3C-0x1F45)
  appendSync(image, 6);
  image.appendFillByte(0, 255);
  appendSync(image, 10);

  // Data Block (ドライバ + MZSD データ、0x1F46 配置)
  {
    const dataBlock = new QdfBlockBuilder();
    dataBlock.appendByte(0xa5); // データ開始マーカ
    dataBlock.appendByte(0x05); // データタイプ
    dataBlock.appendUShortLE(QdfDataBlockSize); // Data Size
    dataBlock.appendBytes(executableData);
    dataBlock.appendFillByteToLength(0, QdfDataBlockSize + 4); // 0xBE04 まで 0 パディング
    appendBlockWithCrc(image, dataBlock);
    appendSync(image, 5); // データブロック後 SYNC x5 (実機ダンプ準拠)
  }

  // 残りを 0 埋めして固定サイズにする
  image.appendFillByteToLength(0, QdfImageSize);

  return image.toUint8Array();
}
