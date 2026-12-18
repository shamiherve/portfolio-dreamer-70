import { useState } from "react";
import { HardDrive } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LOCAL_LIMIT_CHARS, formatBytes, type Persistence } from "@/lib/storage-health";
import { useStorageHealth } from "@/lib/use-storage-health";

const PERSISTENCE: Record<Persistence, string> = {
  accordee: "accordée par ce navigateur",
  refusee: "non accordée par ce navigateur",
  indisponible: "information non fournie par ce navigateur",
};

/** Information discrète sur le stockage de ce navigateur. Lecture seule : ne supprime et ne déplace rien. */
export function StorageStatus() {
  const { health, request } = useStorageHealth();
  const [answer, setAnswer] = useState("");
  if (!health) return null;
  const { persistence, estimate, local } = health;
  const fr = (n: number) => n.toLocaleString("fr-FR");
  return <section className="space-y-2 border-b border-border pb-6 text-sm" aria-label="Stockage de ce navigateur" data-testid="storage-status">
    <h2 className="flex items-center gap-2 text-base font-semibold"><HardDrive className="size-4" aria-hidden />Stockage de ce navigateur</h2>
    <p>Conservation durable : <span className={persistence === "accordee" ? "text-success" : "text-warning"} data-testid="storage-persistence">{PERSISTENCE[persistence]}</span>.
      {persistence === "refusee" && <Button size="sm" variant="outline" className="ml-2" onClick={() => { void request().then(result => setAnswer(result === "accordee" ? "" : "Le navigateur n’a pas accordé la conservation durable ; l’application fonctionne de la même façon.")); }}>Demander</Button>}</p>
    {answer && <p className="text-muted-foreground" role="status">{answer}</p>}
    <p className="text-muted-foreground">Elle réduit le risque d’effacement automatique par le navigateur quand le disque se remplit. Elle ne protège pas d’un nettoyage des données de sites, d’une suppression du profil ou d’un changement de poste : seules vos sauvegardes le font.</p>
    <p data-testid="storage-estimate">{estimate.usage !== null && estimate.quota !== null
      ? `Espace du site selon le navigateur : ${formatBytes(estimate.usage)} utilisés sur ${formatBytes(estimate.quota)} environ.`
      : "Espace du site : estimation non fournie par ce navigateur."}
      {" "}<span className="text-muted-foreground">Estimation pour le site entier (données, cache des cours), pas une mesure exacte de LocalStorage.</span></p>
    <p data-testid="storage-local">{local
      ? `Données Équilibre enregistrées : ${fr(local.chars)} caractères dans ${local.keys} rubrique${local.keys > 1 ? "s" : ""}, soit environ ${fr(Math.round(local.share * 1000) / 10)} % de la limite habituelle de ${fr(LOCAL_LIMIT_CHARS)} caractères.`
      : "Données Équilibre enregistrées : non mesurables dans ce navigateur."}</p>
    {(estimate.low || local?.low) && <p className="text-warning" role="status">Espace faible : un prochain enregistrement pourrait être refusé. Rien n’est supprimé automatiquement ; téléchargez une sauvegarde complète avant toute action.</p>}
  </section>;
}
