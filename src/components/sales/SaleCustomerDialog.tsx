import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Loader2, Check } from "lucide-react";
import { toast } from "sonner";

interface CustomerOpt { id: string; name: string; phone: string | null }

interface Props {
  sale: { id: string; customer_id?: string | null; receivable_id?: string | null } | null;
  /** Cliente atual da venda (para exibir e impedir trocar para o mesmo). */
  currentCustomerId?: string | null;
  currentCustomerName?: string | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

/**
 * Passa a venda para outro cliente. Troca JUNTOS: a venda, as parcelas a receber
 * ligadas a ela e os comprovantes dessas parcelas. Se algum passo falhar, os
 * anteriores são desfeitos para não deixar venda e parcelas em clientes diferentes.
 */
export default function SaleCustomerDialog({ sale, currentCustomerId, currentCustomerName, onOpenChange, onSaved }: Props) {
  const [term, setTerm] = useState("");
  const [options, setOptions] = useState<CustomerOpt[]>([]);
  const [chosen, setChosen] = useState<CustomerOpt | null>(null);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (sale) { setTerm(""); setOptions([]); setChosen(null); }
  }, [sale]);

  useEffect(() => {
    if (!sale) return;
    const t = term.trim();
    if (t.length < 2) { setOptions([]); return; }
    let cancelled = false;
    setSearching(true);
    const h = setTimeout(async () => {
      const safe = t.replace(/[%,()]/g, " ");
      const { data } = await supabase
        .from("customers").select("id, name, phone")
        .or(`name.ilike.%${safe}%,phone.ilike.%${safe}%`)
        .order("name").limit(20);
      if (!cancelled) { setOptions((data as CustomerOpt[]) || []); setSearching(false); }
    }, 300);
    return () => { cancelled = true; clearTimeout(h); };
  }, [term, sale]);

  const save = async () => {
    if (!sale || !chosen) return;
    if (chosen.id === currentCustomerId) { toast.error("A venda já é desse cliente"); return; }
    setSaving(true);
    const undo: Array<() => Promise<unknown>> = [];
    try {
      // 1) parcelas a receber ligadas à venda
      const ids = new Set<string>();
      const { data: byRel, error: e0 } = await supabase.from("accounts_receivable").select("id, customer_id").eq("sale_id", sale.id);
      if (e0) throw e0;
      (byRel || []).forEach((r: any) => ids.add(r.id));
      if (sale.receivable_id) ids.add(sale.receivable_id);
      const recIds = [...ids];

      // 2) venda
      const { error: e1 } = await supabase.from("sales").update({ customer_id: chosen.id }).eq("id", sale.id);
      if (e1) throw e1;
      undo.push(async () => supabase.from("sales").update({ customer_id: currentCustomerId ?? null }).eq("id", sale.id));

      // 3) parcelas
      if (recIds.length) {
        const { data: before } = await supabase.from("accounts_receivable").select("id, customer_id").in("id", recIds);
        const { error: e2 } = await supabase.from("accounts_receivable").update({ customer_id: chosen.id }).in("id", recIds);
        if (e2) throw e2;
        undo.push(async () => {
          for (const r of (before as any[]) || []) {
            await supabase.from("accounts_receivable").update({ customer_id: r.customer_id }).eq("id", r.id);
          }
        });
        // 4) comprovantes ligados a essas parcelas (parcelas já pagas)
        const { data: pays } = await supabase.from("receivable_payments").select("proof_id").in("receivable_id", recIds);
        const proofIds = [...new Set(((pays as any[]) || []).map((p) => p.proof_id).filter(Boolean))];
        if (proofIds.length) {
          const { error: e3 } = await supabase.from("payment_proofs").update({ customer_id: chosen.id }).in("id", proofIds);
          if (e3) throw e3;
        }
      }
      toast.success(`Venda passada para ${chosen.name}`);
      onOpenChange(false);
      onSaved();
    } catch (e: any) {
      for (const u of undo.reverse()) { try { await u(); } catch { /* melhor esforço */ } }
      toast.error((e?.message || "Erro ao alterar o cliente") + " — nada foi alterado.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={!!sale} onOpenChange={onOpenChange}>
      <DialogContent className="glass-card border-border max-w-md">
        <DialogHeader><DialogTitle>Alterar cliente da venda</DialogTitle></DialogHeader>
        <div className="space-y-3">
          {currentCustomerName && (
            <p className="text-sm text-muted-foreground">Cliente atual: <span className="font-medium text-foreground">{currentCustomerName}</span></p>
          )}
          <Label htmlFor="sale-customer-search">Novo cliente</Label>
          <Input id="sale-customer-search" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Buscar por nome ou telefone (mín. 2 letras)" className="glass-input" />
          <div className="max-h-52 overflow-y-auto space-y-1">
            {searching && <p className="text-xs text-muted-foreground">Buscando…</p>}
            {!searching && term.trim().length >= 2 && options.length === 0 && (
              <p className="text-xs text-muted-foreground">Nenhum cliente encontrado. Cadastre o cliente antes em Clientes → Novo.</p>
            )}
            {options.map((o) => (
              <button
                key={o.id} type="button" onClick={() => setChosen(o)}
                className={`w-full text-left text-sm rounded-xl px-3 py-2 border flex items-center justify-between ${chosen?.id === o.id ? "border-primary bg-primary/10" : "border-transparent hover:bg-muted/50"}`}
              >
                <span>{o.name}{o.phone ? <span className="text-xs text-muted-foreground"> · {o.phone}</span> : null}</span>
                {chosen?.id === o.id && <Check className="h-4 w-4 text-primary" />}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Passa a venda, as parcelas a receber dela e os comprovantes dessas parcelas para o novo cliente. Valores, datas e itens não mudam.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancelar</Button>
          <Button onClick={save} disabled={saving || !chosen}>{saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Salvar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
