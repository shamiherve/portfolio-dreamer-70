import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { HardDriveDownload, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BACKUP_ACCESS_EVENT } from "@/components/history/backup-access";
import { listRemoteBackups } from "@/lib/github-app.functions";
import { LOCAL_DATA_EVENT } from "@/lib/local-data-events";
import { PERSIST_TRIGGER_KEYS, WRITE_BLOCK_MESSAGE, decideGate, localPresence, readStorageChoice, recordStorageChoice, remoteVerdict, requestPersistence, type GateDecision, type LocalPresence, type RemoteVerdict } from "@/lib/storage-health";
import { setWriteBlock } from "@/lib/storage-quota";
import { STORAGE_HEALTH_EVENT, useStorageHealth } from "@/lib/use-storage-health";

type View = { presence: LocalPresence; decision: GateDecision; verdict: RemoteVerdict };

/**
 * Sur toutes les pages : repère un stockage patrimonial vide ou incomplet, vérifie seulement alors si des sauvegardes
 * existent (liste, sans téléchargement), et bloque les enregistrements jusqu'au choix explicite de l'utilisateur.
 * Ne restaure, ne télécharge et n'efface jamais rien de lui-même.
 */
export function StorageGuard() {
  const list = useServerFn(listRemoteBackups);
  const verdict = useRef<RemoteVerdict>({ state: "verification" });
  const asked = useRef(false);
  const persistAsked = useRef(false);
  const [view, setView] = useState<View | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const { health } = useStorageHealth();

  const evaluate = useCallback(() => {
    let presence: LocalPresence; let chosen: ReturnType<typeof readStorageChoice>;
    try { presence = localPresence(localStorage); chosen = readStorageChoice(localStorage); }
    catch { setWriteBlock(null); setView(null); return null; }
    const decision = decideGate(presence, chosen, verdict.current);
    // Posé tout de suite, avant tout rendu : aucun enregistrement ne peut passer entre la détection et l'affichage.
    setWriteBlock(decision.blocked ? WRITE_BLOCK_MESSAGE : null);
    setView({ presence, decision, verdict: verdict.current });
    return { presence, chosen };
  }, []);

  const check = useCallback(async () => {
    verdict.current = { state: "verification" }; evaluate();
    try { verdict.current = remoteVerdict(await list()); }
    catch { verdict.current = { state: "inconnue", reason: "Le serveur n’a pas pu être joint (erreur réseau)." }; }
    evaluate();
  }, [list, evaluate]);

  useEffect(() => {
    const read = () => {
      const state = evaluate();
      // Le dépôt n'est interrogé que si ce navigateur n'a pas de données et qu'aucun choix n'a été fait.
      if (state && state.presence.state !== "present" && state.chosen === null && !asked.current) { asked.current = true; void check(); }
    };
    const written = (event: Event) => {
      read();
      const keys: unknown = (event as CustomEvent).detail;
      if (persistAsked.current || !Array.isArray(keys) || !keys.some(k => PERSIST_TRIGGER_KEYS.includes(k))) return;
      // Après une première écriture patrimoniale voulue par l'utilisateur ; un refus ne bloque rien.
      persistAsked.current = true;
      void requestPersistence().then(() => window.dispatchEvent(new Event(STORAGE_HEALTH_EVENT)));
    };
    const recheck = () => { if (asked.current) void check(); };
    read();
    window.addEventListener(LOCAL_DATA_EVENT, written); window.addEventListener("storage", read); window.addEventListener(BACKUP_ACCESS_EVENT, recheck);
    return () => { window.removeEventListener(LOCAL_DATA_EVENT, written); window.removeEventListener("storage", read); window.removeEventListener(BACKUP_ACCESS_EVENT, recheck); setWriteBlock(null); };
  }, [evaluate, check]);

  const choose = () => {
    if (!view) return;
    try { recordStorageChoice(localStorage, view.presence, new Date().toISOString()); setConfirming(false); setError(""); evaluate(); }
    catch { setError("Votre choix n’a pas pu être enregistré dans ce navigateur. Aucune donnée n’a été modifiée."); }
  };

  const low = health !== null && (health.estimate.low || health.local?.low === true);
  const notice = view?.decision.notice ?? null;
  if (!notice && !low) return null;
  const incomplete = view?.presence.state === "incomplet" ? view.presence.missing : null;
  const found = view?.verdict.state === "existent" ? view.verdict : null;
  const unknown = view?.verdict.state === "inconnue" ? view.verdict.reason : null;

  return <div className="border-b border-border bg-card text-sm" data-testid="storage-guard">
    {notice && <section className="mx-auto max-w-7xl space-y-3 px-4 py-4 sm:px-6" role="alert" aria-label="Données locales absentes">
      <p className="flex items-start gap-2 font-medium text-warning"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>{incomplete
          ? `Les données patrimoniales de ce navigateur sont incomplètes : ${incomplete.join(", ")} ${incomplete.length > 1 ? "absents" : "absent"}.`
          : "Aucune donnée patrimoniale exploitable n’a été détectée dans ce navigateur."}{" "}
        {found
          ? `${found.count} sauvegarde${found.count > 1 ? "s" : ""} ${found.count > 1 ? "existent" : "existe"} dans le dépôt GitHub privé${found.latest ? ` (la plus récente établie : ${new Date(found.latest).toLocaleString("fr-FR", { dateStyle: "long", timeStyle: "short" })})` : ""}.`
          : "La présence de sauvegardes dans le dépôt GitHub privé n’a pas pu être vérifiée."}</span></p>
      {unknown && <p className="text-muted-foreground">{unknown} Ouvrez l’accès au coffre dans « Historique & sauvegardes » pour vérifier.</p>}
      <p className="text-muted-foreground">Tant que vous n’avez pas choisi, les enregistrements sont bloqués. Rien n’est téléchargé, déchiffré ni restauré sans votre action, et rien n’est effacé.</p>
      {!confirming && <div className="flex flex-wrap gap-2">
        <Button asChild size="sm"><Link to="/historique"><HardDriveDownload />Restaurer une sauvegarde existante</Link></Button>
        <Button size="sm" variant="outline" onClick={() => { setConfirming(true); setError(""); }}>{incomplete ? "Continuer avec les données présentes" : "Démarrer un nouveau portefeuille"}</Button>
        {unknown && <Button size="sm" variant="ghost" onClick={() => { void check(); }}>Vérifier à nouveau</Button>}
      </div>}
      {confirming && <div className="space-y-2 border-l-2 border-warning pl-3">
        <p>{incomplete
          ? "Vous continuez avec les seules données présentes dans ce navigateur, sans restaurer de sauvegarde. Rien n’est effacé ni complété."
          : "Vous repartez volontairement de zéro dans ce navigateur, sans restaurer de sauvegarde. Les sauvegardes du dépôt restent intactes et pourront toujours être restaurées plus tard."}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="destructive" onClick={choose}>{incomplete ? "Je confirme : continuer sans restaurer" : "Je confirme : repartir de zéro"}</Button>
          <Button size="sm" variant="outline" onClick={() => setConfirming(false)}>Annuler</Button>
        </div>
      </div>}
      {error && <p className="text-destructive" role="alert">{error}</p>}
    </section>}
    {low && <p className="mx-auto flex max-w-7xl items-start gap-2 px-4 py-3 sm:px-6 text-warning" role="status" data-testid="storage-low"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>Espace de stockage du navigateur faible : un prochain enregistrement pourrait être refusé. Rien n’est supprimé automatiquement ; le détail est dans « Historique & sauvegardes ».</span></p>}
  </div>;
}
