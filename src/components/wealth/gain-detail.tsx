import type { AccountCosts, GainLine, GainTotals } from "@/lib/cost-basis";
import { eur } from "@/lib/rebalance";
import { signedEur, signedPct, tone } from "@/lib/performance-display";

const fr = (d: string | null) => d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("fr-FR", { timeZone: "UTC" }) : "—";
const num = (n: number, digits: number) => n.toLocaleString("fr-FR", { maximumFractionDigits: digits });
const signed = (v: number | null) => v === null ? "Indisponible" : signedEur(v);

function Row({ label, value, hint, negate = false }: { label: string; value: number | null; hint?: string; negate?: boolean }) {
  const v = value === null ? null : negate ? -value : value;
  return <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2"><span className="min-w-0 text-xs text-muted-foreground">{label}{hint && <span className="block text-[11px]">{hint}</span>}</span>
    <span className={`shrink-0 tabular-nums ${tone(v)}`}>{signed(v)}</span></div>;
}

/** Synthetic breakdown of the total gain shown in a curve box; every figure comes from the ledger and the curve's own day. */
export function GainSummary({ total, totals, extra, note }: { total: number | null; totals: GainTotals | null; extra?: { label: string; value: number | null }; note?: string }) {
  return <div className="space-y-1 border-t border-border pt-2">
    <div className="flex flex-wrap items-baseline justify-between gap-2"><span className="text-xs font-medium">Gain total depuis l’origine</span>
      <span className={`font-semibold tabular-nums ${tone(total)}`}>{signed(total)}</span></div>
    {totals && <>
      <Row label="Plus-value latente" hint="positions encore détenues" value={totals.latent} />
      <Row label="Plus-value réalisée" hint="positions vendues" value={totals.realized} />
      <Row label="Dividendes enregistrés" value={totals.dividends} />
      <Row label="Frais et taxes isolés" hint="opérations de frais ou de taxe, comptées une fois" value={totals.separateCosts} negate />
      {extra && <Row label={extra.label} value={extra.value} />}
      {totals.residual !== null && Math.abs(totals.residual) >= 0.01 && <Row label="Écart non expliqué par ces lignes" value={totals.residual} />}
      <p className="text-[11px] text-muted-foreground">Frais d’achat et de vente enregistrés : {eur(totals.tradeCosts)}, déjà compris dans les plus-values.</p>
      {totals.hasForeign && <Row label="dont effet de change (estimé)" hint="compris dans la plus-value latente" value={totals.fxEffect} />}
    </>}
    {note && <p className="text-[11px] text-muted-foreground">{note}</p>}
  </div>;
}

export interface GainAccount { id: string; label: string; costs: AccountCosts; lines: GainLine[]; totals: GainTotals; gain: number | null }

/** Per-instrument detail: weighted average cost (trade costs included), latent and realized gains, dividends, costs and currency effect. */
export function GainDetail({ accounts, date }: { accounts: GainAccount[]; date: string }) {
  return <details className="text-sm"><summary className="cursor-pointer font-medium">Détail des gains par instrument au {fr(date)}</summary>
    <div className="mt-2 space-y-4">{accounts.map(a => { const unassigned = a.totals.separateCosts - a.lines.reduce((s, l) => s + l.separateCosts, 0); const free = a.lines.reduce((s, l) => s + l.tradesWithoutCosts, 0); const foreign = a.lines.some(l => l.currency !== "EUR"); const notes = [...a.costs.notes, ...a.lines.flatMap(l => l.notes.map(n => `${l.name} : ${n}`)), ...a.lines.filter(l => l.fxReason).map(l => `${l.name} : effet de change indisponible — ${l.fxReason}`)];
      return <div key={a.id} className="space-y-1">
        <p className="font-medium">{a.label}</p>
        <div className="overflow-x-auto"><table className="w-full min-w-[1040px] text-left text-xs"><thead className="text-muted-foreground"><tr><th className="p-1">Instrument</th><th className="p-1 text-right">Quantité</th><th className="p-1 text-right">Prix de revient moyen</th><th className="p-1 text-right">Coût (frais inclus)</th><th className="p-1 text-right">Valeur</th><th className="p-1 text-right">Plus-value latente</th><th className="p-1 text-right">Plus-value réalisée</th><th className="p-1 text-right">Dividendes</th><th className="p-1 text-right">Frais d’achat / vente</th><th className="p-1 text-right">Taxes isolées</th>{foreign && <><th className="p-1 text-right">Performance en devise</th><th className="p-1 text-right">Effet du cours</th><th className="p-1 text-right">Effet de change</th></>}</tr></thead>
          <tbody>{a.lines.map(l => { const held = l.quantity > 1e-9; return <tr key={l.isin} className="border-t border-border align-top">
            <td className="p-1">{l.name}<span className="block text-muted-foreground">{l.isin}{l.currency !== "EUR" ? ` · coté en ${l.currency}` : ""}{held ? "" : " · position soldée"}</span></td>
            <td className="p-1 text-right tabular-nums">{held ? num(l.quantity, 6) : "0"}</td>
            <td className="p-1 text-right tabular-nums">{l.averageCost === null ? (held ? "Indisponible" : "—") : `${num(l.averageCost, 4)} €`}</td>
            <td className="p-1 text-right tabular-nums">{!held ? "—" : l.cost === null ? "Indisponible" : eur(l.cost)}</td>
            <td className="p-1 text-right tabular-nums">{!held ? "—" : l.value === null ? "Indisponible" : eur(l.value)}{held && l.priceDate && <span className="block text-muted-foreground">cours du {fr(l.priceDate)}</span>}</td>
            <td className={`p-1 text-right tabular-nums ${tone(l.latent)}`}>{!held ? "—" : signed(l.latent)}{held && l.latentPct !== null && <span className="block">{signedPct(l.latentPct)}</span>}</td>
            <td className={`p-1 text-right tabular-nums ${tone(l.realized)}`}>{l.sold ? signed(l.realized) : "—"}</td>
            <td className={`p-1 text-right tabular-nums ${tone(l.dividends)}`}>{l.dividends ? signedEur(l.dividends) : "—"}</td>
            <td className="p-1 text-right tabular-nums">{l.tradeCosts ? eur(l.tradeCosts) : l.trades ? "aucun enregistré" : "—"}</td>
            <td className="p-1 text-right tabular-nums">{l.separateCosts ? eur(l.separateCosts) : "—"}</td>
            {foreign && (l.fx ? <><td className={`p-1 text-right tabular-nums ${tone(l.fx.localReturn, 4)}`}>{signedPct(l.fx.localReturn)}<span className="block text-muted-foreground">en {l.fx.currency}</span></td>
              <td className={`p-1 text-right tabular-nums ${tone(l.fx.priceEffect)}`}>{signedEur(l.fx.priceEffect)}</td>
              <td className={`p-1 text-right tabular-nums ${tone(l.fx.fxEffect)}`}>{signedEur(l.fx.fxEffect)}<span className="block text-muted-foreground">1 € = {num(l.fx.purchaseRate, 4)} → {num(l.fx.currentRate, 4)} {l.fx.currency}{l.fx.carriedRate ? " · dernier taux publié" : ""}</span></td></>
              : <td className="p-1 text-right text-muted-foreground" colSpan={3}>{l.currency === "EUR" || !held ? "—" : "Indisponible"}</td>)}
          </tr>; })}
            {unassigned >= 0.005 && <tr className="border-t border-border align-top"><td className="p-1" colSpan={9}>Frais et taxes non affectés à un instrument<span className="block text-muted-foreground">comptés une fois au niveau du compte</span></td><td className="p-1 text-right tabular-nums">{eur(unassigned)}</td>{foreign && <td colSpan={3} />}</tr>}
            <tr className="border-t border-border font-semibold"><td className="p-1" colSpan={5}>Total {a.label}</td><td className={`p-1 text-right tabular-nums ${tone(a.totals.latent)}`}>{signed(a.totals.latent)}</td><td className={`p-1 text-right tabular-nums ${tone(a.totals.realized)}`}>{signed(a.totals.realized)}</td><td className={`p-1 text-right tabular-nums ${tone(a.totals.dividends)}`}>{signedEur(a.totals.dividends)}</td><td className="p-1 text-right tabular-nums">{eur(a.totals.tradeCosts)}</td><td className="p-1 text-right tabular-nums">{eur(a.totals.separateCosts)}</td>{foreign && <><td /><td className={`p-1 text-right tabular-nums ${tone(a.totals.priceEffect)}`}>{signed(a.totals.priceEffect)}</td><td className={`p-1 text-right tabular-nums ${tone(a.totals.fxEffect)}`}>{signed(a.totals.fxEffect)}</td></>}</tr>
          </tbody></table></div>
        <p className="text-xs text-muted-foreground">Contrôle : plus-value latente {signed(a.totals.latent)} + réalisée {signed(a.totals.realized)} + dividendes {signedEur(a.totals.dividends)} − frais et taxes isolés {eur(a.totals.separateCosts)} = gain total du compte {signed(a.gain)}{a.totals.residual === null ? " (contrôle impossible : une composante est indisponible)" : Math.abs(a.totals.residual) >= 0.01 ? ` ; écart non expliqué ${signedEur(a.totals.residual)}` : " ; aucun écart"}.</p>
        <p className="text-xs text-muted-foreground">Frais réellement enregistrés : {eur(a.costs.tradeCosts)} sur les achats et ventes, {eur(a.costs.separateFees)} d’opérations de frais, {eur(a.costs.separateTaxes)} de taxes{a.costs.withholding ? `, ${eur(a.costs.withholding)} retenus sur les dividendes` : ""}. {free > 0 ? `${free} achat(s) ou vente(s) sans frais enregistrés (ordre gratuit ou frais absents de vos données) : aucun frais n’est ajouté. ` : ""}Les frais de gestion des ETF sont déjà compris dans leurs cours et ne sont jamais comptés à part.</p>
        {a.costs.dividends === 0 && a.lines.some(l => l.quantity > 1e-9) && <p role="status" className="text-xs text-warning">Données à compléter : aucun dividende n’est enregistré sur ce compte. S’il en a été versé, saisissez-les depuis vos relevés ; aucun dividende n’est jamais ajouté automatiquement.</p>}
        {notes.map(n => <p key={n} role="status" className="text-xs text-warning">{n}</p>)}
      </div>; })}
      <p className="text-xs text-muted-foreground">Prix de revient moyen pondéré, frais d’achat inclus ; une division d’actions change la quantité, pas le coût ; une vente retire le coût des quantités vendues. Dividendes : montants nets enregistrés dans le grand livre, comptés une seule fois ; un dividende réinvesti reste un dividende suivi d’un achat distinct. Effet de change : estimation à partir des taux de référence BCE du jour de chaque achat et du jour du cours — le taux réellement appliqué par le courtier n’est pas enregistré, et le taux BCE est fixé avant la clôture américaine ; « effet du cours » + « effet de change » = plus-value latente en euros.</p>
    </div>
  </details>;
}
