import { useEffect, useState } from "react";
import { pwaManager, type PwaState } from "../pwa/pwaManager";

export function usePWA() {
  const [state, setState] = useState<PwaState>(() => pwaManager.getState());

  useEffect(() => {
    setState(pwaManager.getState());
    return pwaManager.subscribe(setState);
  }, []);

  return {
    ...state,
    promptInstall: () => pwaManager.promptInstall(),
    applyUpdate: () => pwaManager.applyUpdate(),
    dismissUpdate: () => pwaManager.dismissUpdate(),
    retryConnection: () => pwaManager.retryConnection(),
  };
}
