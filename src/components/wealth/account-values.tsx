import type { buildWealthSnapshot } from "@/lib/wealth-snapshot";
import { eur } from "@/lib/rebalance";

export function AccountValues({ snapshot }: { snapshot: ReturnType<typeof buildWealthSnapshot> }) {
  return <section className="space-y-3" aria-label="Valeurs des comptes">
    <h2 className="text-lg font-semibold">Valeur totale des comptes</h2>
    <p className="font-mono text-xl">{snapshot.total === null ? `${eur(snapshot.knownTotal)} — total connu, incomplet` : eur(snapshot.total)}</p>
    <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-left text-sm"><thead className="text-xs text-muted-foreground"><tr>{["Compte", "Supports investis", "Liquidités non investies", "Valeur totale"].map((h, i) => <th key={h} className={`p-2 font-medium ${i > 0 ? "num" : ""}`}>{h}</th>)}</tr></thead>
      <tbody>{snapshot.accounts.map(a => <tr key={a.account.id} className="border-t border-border"><td className="p-2">{a.account.name}{!a.account.active && " (désactivé — actifs toujours comptés)"}</td><td className="num p-2 font-mono">{a.invested === null ? "Indisponible" : eur(a.invested)}</td><td className="num p-2 font-mono">{a.cash === null ? "Indisponibles" : eur(a.cash)}</td><td className="num p-2 font-mono">{a.total === null ? "Indisponible" : eur(a.total)}</td></tr>)}</tbody></table></div>
    {snapshot.issues.map(issue => <p key={issue} role="alert" className="text-sm text-warning">{issue}</p>)}
  </section>;
}