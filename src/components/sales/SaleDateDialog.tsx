import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { toSaoPauloDate, todaySP } from "@/lib/tz";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

/** Converte yyyy-MM-dd em um instante ao meio-dia de Brasília (evita virar o dia por fuso). */
export const saleDateToIso = (ymd: string) => new Date(`${ymd}T12:00:00-03:00`).toISOString();

interface Props {
  sale: { id: string; sale_date: string } | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

/**
 * Altera só a data da venda (sale_date). Os vencimentos das parcelas e o
 * restante da venda não mudam — serve para lançar na virada do mês vendas
 * do mês anterior.
 */
export default function SaleDateDialog({ sale, onOpenChange, onSaved }: Props) {
  const [date, setDate] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (sale) setDate(toSaoPauloDate(sale.sale_date));
  }, [sale]);

  const save = async () => {
    if (!sale) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      toast.error("Informe uma data válida");
      return;
    }
    if (date > todaySP()) {
      toast.error("A data da venda não pode ser futura");
      return;
    }
    setSaving(true);
    try {
      const { error } = await supabase.from("sales").update({ sale_date: saleDateToIso(date) }).eq("id", sale.id);
      if (error) throw error;
      toast.success("Data da venda alterada");
      onOpenChange(false);
      onSaved();
    } catch (e: any) {
      toast.error(e.message || "Erro ao alterar a data");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={!!sale} onOpenChange={onOpenChange}>
      <DialogContent className="glass-card border-border max-w-sm">
        <DialogHeader><DialogTitle>Alterar data da venda</DialogTitle></DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="sale-date">Data da venda</Label>
          <Input id="sale-date" type="date" value={date} max={todaySP()} onChange={(e) => setDate(e.target.value)} className="glass-input" />
          <p className="text-xs text-muted-foreground">Muda só a data da venda. Os vencimentos das parcelas não são alterados.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancelar</Button>
          <Button onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Salvar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
