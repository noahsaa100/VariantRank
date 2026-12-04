import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createEvaluation, type CreateEvaluationPayload } from '../api/evaluations';

type EvaluationRunStatus = 'idle' | 'running' | 'succeeded' | 'failed';

interface EvaluationRunContextValue {
  status: EvaluationRunStatus;
  elapsedSeconds: number;
  resultId: string | null;
  error: string | null;
  runEvaluation: (payload: CreateEvaluationPayload) => Promise<{ id: string }>;
  acknowledgeResult: (evaluationId: string) => void;
}

const EvaluationRunContext = createContext<EvaluationRunContextValue | null>(null);

export function EvaluationRunProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<EvaluationRunStatus>('idle');
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [resultId, setResultId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activeRequest = useRef(false);

  useEffect(() => {
    if (status !== 'running' || startedAt === null) return undefined;

    const updateElapsed = () => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 500);
    return () => window.clearInterval(timer);
  }, [startedAt, status]);

  const runEvaluation = useCallback(async (payload: CreateEvaluationPayload) => {
    if (activeRequest.current) throw new Error('An evaluation is already running.');

    activeRequest.current = true;
    setStatus('running');
    setStartedAt(Date.now());
    setElapsedSeconds(0);
    setResultId(null);
    setError(null);

    try {
      const evaluation = await createEvaluation(payload) as { id: string };
      setResultId(evaluation.id);
      setStatus('succeeded');
      return evaluation;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Failed to run evaluation.';
      setError(message);
      setStatus('failed');
      throw cause;
    } finally {
      activeRequest.current = false;
    }
  }, []);

  const acknowledgeResult = useCallback((evaluationId: string) => {
    setResultId((currentResultId) => {
      if (currentResultId !== evaluationId) return currentResultId;
      setStatus('idle');
      setStartedAt(null);
      setElapsedSeconds(0);
      setError(null);
      return null;
    });
  }, []);

  return (
    <EvaluationRunContext.Provider value={{ status, elapsedSeconds, resultId, error, runEvaluation, acknowledgeResult }}>
      {children}
    </EvaluationRunContext.Provider>
  );
}

export function useEvaluationRun() {
  const context = useContext(EvaluationRunContext);
  if (!context) throw new Error('useEvaluationRun must be used within EvaluationRunProvider.');
  return context;
}
