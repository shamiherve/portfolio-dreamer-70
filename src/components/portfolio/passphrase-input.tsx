import { useEffect, useState, type ComponentProps } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Input } from "@/components/ui/input";

/** Champ de phrase secrète : masqué par défaut, un œil l'affiche puis le masque. Affichage seul, la valeur n'est pas touchée. */
export function PassphraseInput({ className, ...props }: Omit<ComponentProps<typeof Input>, "type">) {
  const [shown, setShown] = useState(false);
  // Champ vidé (après envoi ou annulation) : il redevient masqué pour la saisie suivante.
  useEffect(() => { if (!props.value) setShown(false); }, [props.value]);
  return <div className="relative">
    <Input {...props} type={shown ? "text" : "password"} className={`pr-11 ${className ?? ""}`} />
    <button type="button" aria-pressed={shown} aria-label={shown ? "Masquer la saisie" : "Afficher la saisie"} onClick={() => setShown(value => !value)}
      className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring">
      {shown ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
    </button>
  </div>;
}
