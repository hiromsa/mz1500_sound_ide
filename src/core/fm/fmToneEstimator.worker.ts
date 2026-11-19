import {
  type EnvelopeEstimationMode,
  type FmToneEstimateResult,
  estimateFmToneFromAnalysis,
} from './FmToneEstimator';
import type { WavAnalysisResult } from './WavToneAnalyzer';

export interface FmToneEstimatorWorkerRequest {
  id: number;
  analysis: WavAnalysisResult;
  options?: {
    envelopeMode?: EnvelopeEstimationMode;
    keyOffMs?: number;
    renderDurationMs?: number;
  };
}

export type FmToneEstimatorWorkerResponse =
  | { id: number; type: 'progress'; percent: number; phase: string }
  | { id: number; type: 'result'; result: FmToneEstimateResult }
  | { id: number; type: 'error'; message: string };

self.onmessage = async (ev: MessageEvent<FmToneEstimatorWorkerRequest>) => {
  const { id, analysis, options } = ev.data;
  try {
    const result = await estimateFmToneFromAnalysis(analysis, {
      ...options,
      yieldEveryEvaluations: 0,
      onProgress: (percent, phase) => {
        const msg: FmToneEstimatorWorkerResponse = {
          id,
          type: 'progress',
          percent,
          phase,
        };
        self.postMessage(msg);
      },
    });
    const doneMsg: FmToneEstimatorWorkerResponse = {
      id,
      type: 'result',
      result,
    };
    self.postMessage(doneMsg);
  } catch (err) {
    const errMsg: FmToneEstimatorWorkerResponse = {
      id,
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(errMsg);
  }
};
