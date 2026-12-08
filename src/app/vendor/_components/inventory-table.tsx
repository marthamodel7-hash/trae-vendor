'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { ConfirmDialog, toast } from '@/components/ui/overlay';
import { apiFetch } from './api-client';

export type InventoryRow = {
  variantId: string;
  productId: string;
  title: string;
  productStatus: string;
  sku: string;
  size: string;
  color: string;
  stock: number;
};

export default function InventoryTable({ rows }: { rows: InventoryRow[] }) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<InventoryRow | null>(null);
  const [busy, setBusy] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => `${r.title} ${r.sku} ${r.size} ${r.color}`.toLowerCase().includes(q));
  }, [rows, query]);

  const totalLow = rows.filter((r) => r.stock <= 5).length;

  async function confirmDecrease() {
    if (!pending) return;
    const target = Math.max(0, Math.floor(Number(editing[pending.variantId] ?? 0)));
    setBusy(true);
    try {
      await apiFetch(`/api/vendor/products/${pending.productId}/stock`, { method: 'PUT', body: { variantId: pending.variantId, newStock: target } });
      toast('success', `Stock for ${pending.sku} decreased to ${target}.`);
      setPending(null);
      router.refresh();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Stock update failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Input className="h-9 w-64" placeholder="Search product, SKU, size, color…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <span className="text-xs text-white/40">{filtered.length} of {rows.length} variants · {totalLow} low-stock</span>
      </div>

      <div className="overflow-x-auto rounded-card hairline bg-white/[0.02]">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-hairline text-xs font-bold uppercase tracking-widestr text-white/40">
              <th className="px-4 py-3 font-medium">Product</th>
              <th className="px-4 py-3 font-medium">SKU</th>
              <th className="px-4 py-3 font-medium">Size / Color</th>
              <th className="px-4 py-3 font-medium">Stock</th>
              <th className="px-4 py-3 font-medium">Quick decrease</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {filtered.map((r) => {
              const val = editing[r.variantId];
              const proposed = val === undefined ? null : Math.max(0, Math.floor(Number(val || 0)));
              const invalid = proposed !== null && proposed > r.stock;
              return (
                <tr key={r.variantId} className="hover:bg-white/[0.03]">
                  <td className="px-4 py-3">
                    <span className="text-white">{r.title}</span>{' '}
                    {r.productStatus !== 'PUBLISHED' && <Badge tone="neutral">{r.productStatus.toLowerCase()}</Badge>}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-white/40">{r.sku}</td>
                  <td className="px-4 py-3 text-white/60">
                    {r.size} / {r.color}
                  </td>
                  <td className={`px-4 py-3 tabular-nums ${r.stock === 0 ? 'text-danger' : r.stock <= 5 ? 'text-warning' : 'text-white'}`}>{r.stock}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <Input
                        className="h-8 w-20 py-1"
                        inputMode="numeric"
                        placeholder={`≤ ${r.stock}`}
                        value={val ?? ''}
                        onChange={(e) => setEditing((prev) => ({ ...prev, [r.variantId]: e.target.value }))}
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={proposed === null || proposed === r.stock}
                        onClick={() => setPending({ ...r, stock: proposed ?? r.stock })}
                        title="Emergency decrease only — increases go through product change review"
                      >
                        Set
                      </Button>
                      {invalid && <span className="text-xs text-danger">increase blocked</span>}
                    </div>
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-10 text-center text-sm text-white/60">
                  No variants match “{query}”.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-xs text-white/40">
        Direct edits here can only <span className="text-white">decrease</span> stock (oversold/unavailable items) and are audit-logged. Increasing stock is a catalog
        change — submit it from the product page so it goes through review.
      </p>

      <ConfirmDialog
        open={!!pending}
        title="Decrease stock?"
        body={pending ? `${pending.sku} (${pending.title} — ${pending.size}/${pending.color}): ${pending.stock} → ${Math.max(0, Math.floor(Number(editing[pending.variantId] ?? 0)))}. This is applied immediately and logged.` : ''}
        confirmLabel="Decrease stock"
        danger
        loading={busy}
        onConfirm={confirmDecrease}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}
