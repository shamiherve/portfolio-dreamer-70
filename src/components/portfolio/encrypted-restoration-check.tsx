import { useState } from "react";
import { FlaskConical } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { decryptCompleteBackup } from "@/lib/encrypted-backup";
import { simulateEncryptedRestoration, type RestorationTestSummary } from "@/lib/encrypted-restoration-test";
import { downloadEncryptedBackupForTest } from "@/lib/github-app.functions";

const FILENAME = "equilibre-v2-2026-12-14-15-35-27.json.enc";
type TestSuccess = RestorationTestSummary & { filename: string; size: number; sha256: string; downloadedAt: string; localUnchanged: true };

const storageSnapshot = () => Object.fromEntries(
  Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => key !== null)
    .sort()
    .map(key => [key, localStorage.getItem(key)]),
);

export function EncryptedRestorationCheck({ ready }: { ready: boolean }) {
  const download = useServerFn(downloadEncryptedBackupForTest);
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TestSuccess | null>(null);

  const submit = async () => {
    setBusy(true); setError(""); setResult(null);
    const before = storageSnapshot();
    try {
      const downloaded = await download({ data: { filename: FILENAME } });
      if (!downloaded.ok) throw new Error(downloaded.message);
      const plainJson = await decryptCompleteBackup(downloaded.content, passphrase);
      const summary = simulateEncryptedRestoration(plainJson);
      const unchanged = JSON.stringify(before) === JSON.stringify(storageSnapshot());
      if (!unchanged) throw new Error("Le contrôle du LocalStorage réel signale une différence.");
      setResult({ ...summary, filename: downloaded.filename, size: downloaded.size, sha256: downloaded.sha256, downloadedAt: downloaded.downloadedAt, localUnchanged: true });
    } catch (cause) {
      setError(`${cause instanceof Error ? cause.message : "Test impossible"}. Aucune restauration réelle n’a été effectuée.`);
    } finally {
      setPassphrase(""); setBusy(false);
    }
  };

  return <div className="space-y-3 border-t border-border pt-3">
    <Button size="sm" variant="outline" disabled={!ready || busy} onClick={() => { setOpen(value => !value); setError(""); setResult(null); }}>
      <FlaskConical className="text-info" />Tester le déchiffrement et la restauration isolée
    </Button>
    {open && <form className="space-y-3 border-l-2 border-info bg-surface-muted p-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="space-y-1 text-sm">
        <p className="font-semibold">Test final · <span className="font-mono break-all">backups/{FILENAME}</span></p>
        <p>Le fichier chiffré sera téléchargé, puis déchiffré uniquement dans ce navigateur. La restauration utilise une mémoire temporaire isolée.</p>
        <p className="text-warning">Aucune donnée réelle ne sera remplacée. La phrase secrète n’est ni transmise ni enregistrée.</p>
      </div>
      <div className="space-y-1"><Label htmlFor="restoration-test-passphrase">Phrase secrète de cette sauvegarde</Label><Input id="restoration-test-passphrase" type="password" autoComplete="off" minLength={12} required value={passphrase} onChange={event => setPassphrase(event.target.value)} /></div>
      <Button type="submit" size="sm" disabled={busy || !passphrase}>{busy ? "Téléchargement, déchiffrement et test…" : "Lancer le test isolé"}</Button>
    </form>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {result && <div role="status" aria-label="Résultat du test de restauration isolée" className="space-y-2 text-sm">
      <p className="font-semibold text-success">Déchiffrement AES-GCM réussi · authenticité cryptographique vérifiée.</p>
      <p className="text-success">Validation JSON complète v2 réussie · restauration simulée réussie et sections identiques au fichier déchiffré.</p>
      <p>Sections présentes : {result.sections.join(" · ")}.</p>
      <p className="text-muted-foreground">{result.positionsEtf} positions ETF · {result.holdings} positions non-ETF · {result.accounts} comptes · {result.events} événements · {result.simulations} simulations.</p>
      <p className="font-semibold text-success">LocalStorage réel strictement inchangé.</p>
      <p>Fichier vérifié : <span className="font-mono break-all">backups/{result.filename}</span> · {result.size.toLocaleString("fr-FR")} octets.</p>
      <p className="font-mono text-xs break-all text-muted-foreground">{result.sha256}</p>
      <p className="text-muted-foreground">Le nom utilise UTC : 15:35:27 UTC correspond à 16:35:27 à Paris (UTC+1), heure affichée par l’interface.</p>
    </div>}
  </div>;
}
