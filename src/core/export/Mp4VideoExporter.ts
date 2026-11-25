import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { renderPianoRollFrame } from './PianoRollCanvasRenderer';
import type { PianoRollTimeline } from './PianoRollTimelineBuilder';

export type Mp4Resolution = '720p' | '1080p';
export type Mp4FrameRate = 30 | 60;

export interface Mp4ExportOptions {
  readonly resolution: Mp4Resolution;
  readonly fps: Mp4FrameRate;
  readonly videoBitrate?: number;
  readonly audioBitrate?: number;
}

export interface Mp4SupportReport {
  readonly supported: boolean;
  readonly reason: string | null;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
}

export interface Mp4EncodeProgress {
  readonly currentFrame: number;
  readonly totalFrames: number;
  readonly ratio: number;
  readonly phase: 'encoding' | 'finalizing';
}

export interface Mp4ExportResult {
  readonly blob: Blob;
  readonly byteLength: number;
  readonly durationSeconds: number;
  readonly width: number;
  readonly height: number;
  readonly fps: Mp4FrameRate;
  readonly videoCodec: string;
}

const H264_CODEC_CANDIDATES = [
  'avc1.64002a', // High Profile Level 4.2 (1080p60 対応)
  'avc1.4d002a', // Main Profile Level 4.2
  'avc1.640028', // High Profile Level 4.0
  'avc1.4d001f', // Main Profile Level 3.1
  'avc1.42001f', // Baseline Level 3.1
];

export function resolveDimensions(resolution: Mp4Resolution): { width: number; height: number } {
  return resolution === '1080p'
    ? { width: 1920, height: 1080 }
    : { width: 1280, height: 720 };
}

/**
 * 現在のブラウザで WebCodecs による H.264 + AAC の MP4 生成が可能か判定する。
 */
export async function probeMp4ExportSupport(
  resolution: Mp4Resolution = '720p',
  fps: Mp4FrameRate = 60,
): Promise<Mp4SupportReport> {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof AudioEncoder === 'undefined' ||
    typeof VideoFrame === 'undefined' ||
    typeof AudioData === 'undefined'
  ) {
    return {
      supported: false,
      reason: 'このブラウザは WebCodecs API (VideoEncoder / AudioEncoder) に対応していません。Chrome または Edge の最新版をご利用ください。',
      videoCodec: null,
      audioCodec: null,
    };
  }

  const { width, height } = resolveDimensions(resolution);
  const bitrate = resolution === '1080p' ? 8_000_000 : 4_500_000;

  let selectedVideoCodec: string | null = null;
  for (const codec of H264_CODEC_CANDIDATES) {
    try {
      const res = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
      });
      if (res.supported) {
        selectedVideoCodec = codec;
        break;
      }
    } catch {
      // 未対応プロファイルは無視して次を試す
    }
  }

  if (selectedVideoCodec === null) {
    return {
      supported: false,
      reason: `この環境は H.264 (${width}x${height} @ ${fps}fps) の VideoEncoder エンコードに対応していません。`,
      videoCodec: null,
      audioCodec: null,
    };
  }

  const audioCodec = 'mp4a.40.2';
  try {
    const audioRes = await AudioEncoder.isConfigSupported({
      codec: audioCodec,
      sampleRate: 48000,
      numberOfChannels: 2,
      bitrate: 192_000,
    });
    if (!audioRes.supported) {
      return {
        supported: false,
        reason: 'この環境は AAC (mp4a.40.2) の AudioEncoder エンコードに対応していません。',
        videoCodec: selectedVideoCodec,
        audioCodec: null,
      };
    }
  } catch {
    return {
      supported: false,
      reason: 'AudioEncoder の AAC サポート確認に失敗しました。',
      videoCodec: selectedVideoCodec,
      audioCodec: null,
    };
  }

  return {
    supported: true,
    reason: null,
    videoCodec: selectedVideoCodec,
    audioCodec,
  };
}

/**
 * 事前シミュレーション済みタイムラインを WebCodecs + mp4-muxer で MP4 ファイルへ変換する。
 */
export async function exportTimelineToMp4(
  timeline: PianoRollTimeline,
  options: Mp4ExportOptions,
  onProgress?: (progress: Mp4EncodeProgress) => void,
  abortSignal?: AbortSignal,
): Promise<Mp4ExportResult> {
  const support = await probeMp4ExportSupport(options.resolution, options.fps);
  if (!support.supported || !support.videoCodec || !support.audioCodec) {
    throw new Error(support.reason ?? 'MP4 エンコードに対応していません。');
  }

  const { width, height } = resolveDimensions(options.resolution);
  const fps = options.fps;
  const videoBitrate = options.videoBitrate ?? (options.resolution === '1080p' ? 8_000_000 : 4_500_000);
  const audioBitrate = options.audioBitrate ?? 192_000;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (ctx === null) {
    throw new Error('2D Canvas コンテキストの初期化に失敗しました。');
  }

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
    },
    audio: {
      codec: 'aac',
      sampleRate: timeline.sampleRate,
      numberOfChannels: 2,
    },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let fatalError: Error | null = null;
  const recordEncoderError = (err: unknown): void => {
    if (fatalError === null) {
      fatalError = err instanceof Error ? err : new Error(String(err));
    }
  };

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
    },
    error: recordEncoderError,
  });

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => {
      muxer.addAudioChunk(chunk, meta);
    },
    error: recordEncoderError,
  });

  videoEncoder.configure({
    codec: support.videoCodec,
    width,
    height,
    bitrate: videoBitrate,
    framerate: fps,
    latencyMode: 'quality',
  });

  audioEncoder.configure({
    codec: support.audioCodec,
    sampleRate: timeline.sampleRate,
    numberOfChannels: 2,
    bitrate: audioBitrate,
  });

  try {
    const simStep = timeline.frameRate / fps; // 60fps -> 1, 30fps -> 2
    const totalVideoFrames = Math.max(1, Math.floor(timeline.totalFrames / simStep));
    const frameDurationUs = Math.round(1_000_000 / fps);

    const totalAudioFrames = Math.floor(timeline.audioPcm.length / 2);
    const audioChunkSize = 2048;
    let nextAudioFrame = 0;

    for (let vFrame = 0; vFrame < totalVideoFrames; vFrame++) {
      if (abortSignal?.aborted) {
        throw new DOMException('MP4 エクスポートがキャンセルされました。', 'AbortError');
      }
      if (fatalError !== null) {
        throw fatalError;
      }

      const simFrame = Math.min(timeline.totalFrames - 1, Math.round(vFrame * simStep));
      renderPianoRollFrame(ctx, timeline, simFrame, width, height);

      const videoTimestampUs = Math.round((vFrame * 1_000_000) / fps);
      const frame = new VideoFrame(canvas, {
        timestamp: videoTimestampUs,
        duration: frameDurationUs,
      });
      videoEncoder.encode(frame, { keyFrame: vFrame % (fps * 2) === 0 });
      frame.close();

      // 現在の映像タイムスタンプに追従する分だけ音声チャンクを投入し、両トラックを同期前進させる
      const targetAudioFrame = Math.min(
        totalAudioFrames,
        Math.ceil(((vFrame + 1) * timeline.sampleRate) / fps),
      );
      while (nextAudioFrame < targetAudioFrame) {
        const chunkFrames = Math.min(audioChunkSize, totalAudioFrames - nextAudioFrame);
        const slice = timeline.audioPcm.slice(
          nextAudioFrame * 2,
          (nextAudioFrame + chunkFrames) * 2,
        );
        const audioData = new AudioData({
          format: 'f32',
          sampleRate: timeline.sampleRate,
          numberOfChannels: 2,
          numberOfFrames: chunkFrames,
          timestamp: Math.round((nextAudioFrame * 1_000_000) / timeline.sampleRate),
          data: slice,
        });
        audioEncoder.encode(audioData);
        audioData.close();
        nextAudioFrame += chunkFrames;
      }

      // キュー過多によるメモリ膨張を防ぎつつ UI スレッドへ制御を戻す
      while (
        (videoEncoder.encodeQueueSize > 6 || audioEncoder.encodeQueueSize > 12) &&
        fatalError === null &&
        !abortSignal?.aborted
      ) {
        await sleepMs(4);
      }

      if (vFrame % (options.resolution === '1080p' ? 2 : 4) === 0 || vFrame === totalVideoFrames - 1) {
        onProgress?.({
          currentFrame: vFrame + 1,
          totalFrames: totalVideoFrames,
          ratio: (vFrame + 1) / totalVideoFrames,
          phase: 'encoding',
        });
        await sleepMs(0);
      }
    }

    // 端数音声の残りを投入
    while (nextAudioFrame < totalAudioFrames) {
      if (abortSignal?.aborted) {
        throw new DOMException('MP4 エクスポートがキャンセルされました。', 'AbortError');
      }
      const chunkFrames = Math.min(audioChunkSize, totalAudioFrames - nextAudioFrame);
      const slice = timeline.audioPcm.slice(
        nextAudioFrame * 2,
        (nextAudioFrame + chunkFrames) * 2,
      );
      const audioData = new AudioData({
        format: 'f32',
        sampleRate: timeline.sampleRate,
        numberOfChannels: 2,
        numberOfFrames: chunkFrames,
        timestamp: Math.round((nextAudioFrame * 1_000_000) / timeline.sampleRate),
        data: slice,
      });
      audioEncoder.encode(audioData);
      audioData.close();
      nextAudioFrame += chunkFrames;
    }

    onProgress?.({
      currentFrame: totalVideoFrames,
      totalFrames: totalVideoFrames,
      ratio: 1,
      phase: 'finalizing',
    });

    await Promise.all([videoEncoder.flush(), audioEncoder.flush()]);
    if (fatalError !== null) {
      throw fatalError;
    }

    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    return {
      blob,
      byteLength: blob.size,
      durationSeconds: timeline.durationSeconds,
      width,
      height,
      fps,
      videoCodec: support.videoCodec,
    };
  } finally {
    try {
      if (videoEncoder.state !== 'closed') videoEncoder.close();
    } catch {
      // ignore close errors
    }
    try {
      if (audioEncoder.state !== 'closed') audioEncoder.close();
    } catch {
      // ignore close errors
    }
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
