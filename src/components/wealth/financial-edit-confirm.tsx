import { Button } from "@/components/ui/button";
import type { FieldChange } from "@/lib/financial-edit";

const show = (v: unknown) => v === null || v === undefined || v === "" || (typeof v === "number" && Number.isNaN(v)) ? "Non renseigné" : typeof v === "number" ? v.toLocaleString("fr-FR", { maximumFractionDigits: 8 }) : String(v);

export function FinancialEditConfirm({ changes, onConfirm, onCancel }: { changes: FieldChange[]; onConfirm: () => void; onCancel: () => void }) {
  return <section role="dialog" aria-label="Confirmer la modification financière" className="space-y-3 rounded-md border border-warning/60 bg-surface p-4">
    <h3 className="font-semibold">Confirmer la modification des données financières</h3>
    <table className="w-full text-left text-sm"><thead className="text-xs text-muted-foreground"><tr><th className="py-1">Champ</th><th>Ancienne valeur</th><th>Nouvelle valeur</th></tr></thead>
      <tbody>{changes.map(c => <tr key={c.field} className="border-t border-border"><td className="py-1">{c.label}</td><td className="font-mono">{show(c.before)}</td><td className="font-mono">{show(c.after)}</td></tr>)}</tbody></table>
    <p className="text-xs text-muted-foreground">Cette modification manuelle change la valorisation actuelle. Aucune opération n’est créée, les opérations historiques sont conservées et l’historique des courbes n’est pas réécrit. Elle sera inscrite, datée, dans le journal des modifications.</p>
    <div className="flex flex-wrap gap-2"><Button size="sm" onClick={onConfirm}>Confirmer la modification</Button><Button size="sm" variant="outline" onClick={onCancel}>Annuler</Button></div>
  </section>;
}
