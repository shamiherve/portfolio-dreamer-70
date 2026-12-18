import { useId, useState } from "react";
import { FlaskConical } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PassphraseInput } from "@/components/portfolio/passphrase-input";
import { downloadEncryptedBackupForTest } from "@/lib/github-app.functions";
import { runRemoteRestorationTest, type RemoteRestorationResult } from "@/lib/remote-restoration-test";

const DEFAULT_PATH = "backups/equilibre-v2-2026-12-14-15-35-27.json.enc";
const DEFAULT_LABEL = "Tester le déchiffrement et la restauration isolée";
const exportedAt = (iso: string) => { const date = new Date(iso); return Number.isFinite(date.getTime()) ? date.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "medium" }) : iso; };

/** Test isolé d'un fichier chiffré du dépôt privé : aucune restauration réelle, aucun bouton pour en lancer une. */
export function EncryptedRestorationCheck({ ready, path = DEFAULT_PATH, label = DEFAULT_LABEL }: { ready: boolean; path?: string; label?: string }) {
  const download = useServerFn(downloadEncryptedBackupForTest);
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<RemoteRestorationResult | null>(null);

  const submit = async () => {
    setBusy(true); setError(""); setResult(null);
    try {
      setResult(await runRemoteRestorationTest({ path, passphrase, download, storage: localStorage }));
    } catch (cause) {
      setError(`${(cause instanceof Error ? cause.message : "Test impossible").replace(/\.$/, "")}. Aucune restauration réelle n’a été effectuée.`);
    } finally {
      setPassphrase(""); setBusy(false);
    }
  };

  return <div className="space-y-3 border-t border-border pt-3">
    <Button size="sm" variant="outline" disabled={!ready || busy} onClick={() => { setOpen(value => !value); setError(""); setResult(null); }}>
      <FlaskConical className="text-info" />{label}
    </Button>
    {open && <form className="space-y-3 border-l-2 border-info bg-surface-muted p-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="space-y-1 text-sm">
        <p className="font-semibold">Test isolé · <span className="font-mono break-all">{path}</span></p>
        <p>Le fichier chiffré sera téléchargé, puis déchiffré uniquement dans ce navigateur. La restauration utilise une mémoire temporaire isolée.</p>
        <p className="text-warning">Aucune donnée réelle ne sera remplacée. La phrase secrète n’est ni transmise ni enregistrée.</p>
      </div>
      <div className="space-y-1"><Label htmlFor={fieldId}>Phrase secrète de cette sauvegarde</Label><PassphraseInput id={fieldId} autoComplete="off" minLength={12} required value={passphrase} onChange={event => setPassphrase(event.target.value)} /></div>
      <Button type="submit" size="sm" disabled={busy || !passphrase}>{busy ? "Téléchargement, déchiffrement et test…" : "Lancer le test isolé"}</Button>
    </form>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {result && <div role="status" aria-label="Résultat du test de restauration isolée" className="space-y-2 text-sm">
      <p className="font-semibold text-success">Déchiffrement AES-GCM réussi · authenticité cryptographique vérifiée.</p>
      <p className="text-success">Validation JSON complète v2 réussie · restauration simulée réussie et sections identiques au fichier déchiffré.</p>
      <p>Sections présentes : {result.sections.join(" · ")}.</p>
      <p className="text-muted-foreground">{result.positionsEtf} positions ETF · {result.holdings} positions non-ETF · {result.accounts} comptes · {result.events} événements · {result.simulations} simulations.</p>
      <p className="font-semibold text-success">LocalStorage réel strictement inchangé.</p>
      <p>Fichier vérifié : <span className="font-mono break-all">{result.path}</span> · {result.size.toLocaleString("fr-FR")} octets.</p>
      <p className="font-mono text-xs break-all text-muted-foreground">{result.sha256}</p>
      {result.path === DEFAULT_PATH && <p className="text-muted-foreground">Le nom utilise UTC : 15:35:27 UTC correspond à 16:35:27 à Paris (UTC+1), heure affichée par l’interface.</p>}
      <div className="space-y-2 border-t border-border pt-2" data-testid="restoration-comparison">
        <p className="font-semibold">Comparaison avec les données actuelles de ce navigateur</p>
        {result.comparison.available ? <>
          <p className="text-muted-foreground">Sauvegarde créée le {exportedAt(result.comparison.backupExportedAt)}. Comparaison en lecture seule : rien n’est remplacé.</p>
          <div className="overflow-x-auto"><table className="w-full text-left text-sm tabular-nums">
            <thead className="text-xs text-muted-foreground"><tr><th className="py-1 pr-3 font-normal">Élément</th><th className="py-1 pr-3 text-right font-normal">Sauvegarde</th><th className="py-1 text-right font-normal">Actuel</th></tr></thead>
            <tbody>{result.comparison.counts.map(row => <tr key={row.label} className="border-t border-border"><td className="py-1 pr-3">{row.label}</td><td className="py-1 pr-3 text-right">{row.backup}</td><td className={`py-1 text-right ${row.backup === row.current ? "" : "text-warning"}`}>{row.current}</td></tr>)}</tbody>
          </table></div>
          <ul className="space-y-1">{result.comparison.sections.map(section => <li key={section.label} className={section.identical ? "text-success" : "text-warning"}>{section.label} : {section.identical ? "identique aux données actuelles" : "différent des données actuelles"}</li>)}</ul>
        </> : <p className="text-warning">{result.comparison.reason}</p>}
      </div>
    </div>}
  </div>;
}
