import { useCallback, useEffect, useState } from "react";
import { LOCAL_DATA_EVENT } from "./local-data-events";
import { localUsage, readEstimate, readPersistence, requestPersistence, type EstimateView, type LocalUsage, type Persistence } from "./storage-health";

/** Signale qu'une demande de conservation durable vient d'aboutir, pour rafraîchir les affichages. */
export const STORAGE_HEALTH_EVENT = "equilibre-storage-health";
export type StorageHealth = { persistence: Persistence; estimate: EstimateView; local: LocalUsage | null };

/** État du stockage relu au démarrage et après chaque écriture locale vérifiée. Lecture seule. */
export function useStorageHealth() {
  const [health, setHealth] = useState<StorageHealth | null>(null);
  const refresh = useCallback(async () => {
    let local: LocalUsage | null = null;
    try { local = localUsage(localStorage); } catch { /* stockage inaccessible : affiché comme non mesuré */ }
    const [persistence, estimate] = await Promise.all([readPersistence(), readEstimate()]);
    setHealth({ persistence, estimate, local });
  }, []);
  useEffect(() => {
    const read = () => { void refresh(); };
    read();
    window.addEventListener(LOCAL_DATA_EVENT, read); window.addEventListener(STORAGE_HEALTH_EVENT, read);
    return () => { window.removeEventListener(LOCAL_DATA_EVENT, read); window.removeEventListener(STORAGE_HEALTH_EVENT, read); };
  }, [refresh]);
  const request = useCallback(async () => {
    const outcome = await requestPersistence();
    window.dispatchEvent(new Event(STORAGE_HEALTH_EVENT));
    return outcome;
  }, []);
  return { health, request };
}
