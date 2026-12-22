import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

const TOAST_MS = 5200;

type ToastApi = {
  show: (message: string, undo?: () => void) => void;
};

const ToastCtx = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const ctx = useContext(ToastCtx);
  if (!ctx) throw new Error("useToast requires ToastHost");
  return ctx;
}

/** For views that still work when rendered outside the app shell, such as tests. */
export function useOptionalToast(): ToastApi | null {
  return useContext(ToastCtx);
}

type ToastState = { message: string; undo?: () => void };

export function ToastHost({ children }: { children?: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const show = useCallback((message: string, undo?: () => void) => {
    if (timer.current !== null) clearTimeout(timer.current);
    setToast(undo ? { message, undo } : { message });
    timer.current = setTimeout(() => {
      timer.current = null;
      setToast(null);
    }, TOAST_MS);
  }, []);

  const api = useMemo<ToastApi>(() => ({ show }), [show]);

  const onUndo = () => {
    const undo = toast?.undo;
    clearTimer();
    setToast(null);
    if (undo) undo();
  };

  return (
    <ToastCtx.Provider value={api}>
      {children}
      {toast && (
        <div className="toast on" role="status">
          <span>{toast.message}</span>
          {toast.undo && (
            <button type="button" onClick={onUndo}>
              Undo
            </button>
          )}
        </div>
      )}
    </ToastCtx.Provider>
  );
}
