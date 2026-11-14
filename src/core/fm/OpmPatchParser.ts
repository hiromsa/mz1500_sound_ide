/**
 * VOPM 互換 `.opm` テキスト形式の音色バンクパーサ。
 * パース結果を IDE 共通の `FmToneData[]` へ変換する純粋関数を提供する。
 */
import type { FmToneData, OperatorParams } from './FmTone';

/** パース中の未確定パッチデータ */
interface PendingPatch {
  id: number;
  name: string;
  alg: number;
  fb: number;
  m1?: OperatorParams;
  c1?: OperatorParams;
  m2?: OperatorParams;
  c2?: OperatorParams;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function parseIntTokens(raw: string): number[] {
  return raw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(token => Number.parseInt(token, 10))
    .filter(n => !Number.isNaN(n));
}

function parseOperatorLine(raw: string): OperatorParams | null {
  const nums = parseIntTokens(raw);
  if (nums.length < 11) return null;
  return {
    ar: clampInt(nums[0], 0, 31),
    d1r: clampInt(nums[1], 0, 31),
    d2r: clampInt(nums[2], 0, 31),
    rr: clampInt(nums[3], 0, 31),
    d1l: clampInt(nums[4], 0, 15),
    tl: clampInt(nums[5], 0, 127),
    ks: clampInt(nums[6], 0, 3),
    mul: clampInt(nums[7], 0, 15),
    dt1: clampInt(nums[8], 0, 7),
    dt2: clampInt(nums[9], 0, 3),
    ame: nums[10] !== 0,
  };
}

function finalizePatch(pending: PendingPatch | null): FmToneData | null {
  if (!pending || !pending.m1 || !pending.c1 || !pending.m2 || !pending.c2) {
    return null;
  }
  return {
    id: pending.id,
    name: pending.name,
    alg: pending.alg,
    fb: pending.fb,
    ops: [pending.m1, pending.c1, pending.m2, pending.c2],
  };
}

/**
 * VOPM 互換の `.opm` テキストから `FmToneData` 配列を抽出する。
 * `@:N Name` / `//@:N Name` の双方に対応し、M1/C1/M2/C2 が揃ったパッチのみ返す。
 */
export function parseOpmPatches(text: string): FmToneData[] {
  const results: FmToneData[] = [];
  let current: PendingPatch | null = null;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // `@:0 E.Piano` または `//@:0 E.Piano` (`//@:[Num]` のような説明行は数値でないため除外)
    const headerMatch = line.match(/^(?:\/\/)?@:(\d+)\s*(.*)$/);
    if (headerMatch) {
      const completed = finalizePatch(current);
      if (completed) results.push(completed);

      const rawId = Number.parseInt(headerMatch[1], 10);
      const name = headerMatch[2].trim();
      current = {
        id: rawId + 1, // OPM は 0-indexed が一般的なため MML の 1-indexed に合わせる
        name: name || `OPM ${rawId}`,
        alg: 0,
        fb: 0,
      };
      continue;
    }

    if (line.startsWith('//') || line.startsWith(';') || !current) continue;

    if (/^CH:/i.test(line)) {
      const nums = parseIntTokens(line.slice(3));
      // CH: PAN FL CON AMS PMS SLOT NE
      if (nums.length >= 3) {
        current.fb = clampInt(nums[1], 0, 7);
        current.alg = clampInt(nums[2], 0, 7);
      }
      continue;
    }

    if (/^M1:/i.test(line)) {
      const op = parseOperatorLine(line.slice(3));
      if (op) current.m1 = op;
    } else if (/^C1:/i.test(line)) {
      const op = parseOperatorLine(line.slice(3));
      if (op) current.c1 = op;
    } else if (/^M2:/i.test(line)) {
      const op = parseOperatorLine(line.slice(3));
      if (op) current.m2 = op;
    } else if (/^C2:/i.test(line)) {
      const op = parseOperatorLine(line.slice(3));
      if (op) current.c2 = op;
    }
  }

  const last = finalizePatch(current);
  if (last) results.push(last);

  return results;
}
