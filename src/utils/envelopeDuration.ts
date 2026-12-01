/**
 * 1フレーム = 1/60秒 として、フレーム長を人間が直感的に把握できる実時間表記へ変換する。
 */
export function formatEnvelopeDuration(frames: number): string {
  const safeFrames = Math.max(0, frames);
  if (safeFrames < 6) {
    return `${Math.round((safeFrames / 60) * 1000)}ms`;
  }
  return `${(safeFrames / 60).toFixed(2)}秒`;
}
