import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { db } from '../../db';
import type { Business, Customer, GstNote, Invoice, Purchase, Supplier } from '../../db/types';
import { useActiveBusiness } from '../hooks/useActiveBusiness';
import { useLiveQuery } from '../hooks/useLiveQuery';
import Money from '../components/Money';
import { toMoney } from '../../domain/money';
import { GST_SLABS, isInterstate, roundOffToNearestRupee, splitTax } from '../../domain/gst';
import {
  NoteService, NoteValidationError, noteEffectSign, noteKindOf, noteLabel,
  type NoteKind, type NoteSide,
} from '../../domain/NoteService';
import { log } from '../../lib/log';
import { sortByName } from '../../lib/sort';

const input = 'w-full h-8 rounded-md border border-border bg-surface px-2.5 text-[13px] text-fg placeholder:text-fg-subtle focus:border-border-strong focus:outline-none focus:ring-1 focus:ring-ring';
const today = () => new Date().toISOString().slice(0, 10);

interface FormLine { description: string; hsn: string; amount: string; rate: number }
const blankLine = (): FormLine => ({ description: '', hsn: '', amount: '', rate: 18 });

function parseAmount(s: string): number {
  try { return s.trim() ? Number(toMoney(s.trim())) : 0; } catch { return 0; }
}

export default function NotesPage() {
  const { businessId, deviceId, loading } = useActiveBusiness();
  const [params, setParams] = useSearchParams();
  const side: NoteSide = params.get('side') === 'purchase' ? 'PURCHASE' : 'SALES';
  const [formKind, setFormKind] = useState<NoteKind | null>(null);
  const [reload, setReload] = useState(0);

  const notes = useLiveQuery<GstNote[]>(async () => {
    if (!businessId) return [];
    const rows = await db.gst_notes.where('business_id').equals(businessId).toArray();
    return rows.sort((a, b) => (a.note_date < b.note_date ? 1 : a.note_date > b.note_date ? -1 : a.created_at < b.created_at ? 1 : -1));
  }, [businessId, reload], [] as GstNote[]);
  const customers = useLiveQuery<Customer[]>(
    async () => (businessId ? sortByName(await db.customers.where('business_id').equals(businessId).toArray()) : []),
    [businessId], [] as Customer[]);
  const suppliers = useLiveQuery<Supplier[]>(
    async () => (businessId ? sortByName(await db.suppliers.where('business_id').equals(businessId).toArray()) : []),
    [businessId], [] as Supplier[]);

  const partyName = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of customers ?? []) m.set(c.id, c.name);
    for (const s of suppliers ?? []) m.set(s.id, s.name);
    return m;
  }, [customers, suppliers]);

  const rows = (notes ?? []).filter((n) => (side === 'SALES') === (n.direction === 'OUTWARD'));
  const totals = rows.reduce((s, n) => s + noteEffectSign(n) * n.total_paise, 0);

  if (loading) return <div className="p-6 text-fg-muted">Loading...</div>;
  if (!businessId || !deviceId) return <div className="p-6 text-fg-muted">Finish onboarding first.</div>;

  return (
    <div className="p-6 flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold text-fg">Debit &amp; Credit Notes</h1>
        <div className="flex gap-2">
          <button type="button" onClick={() => setFormKind('DEBIT')}
            className="h-8 rounded-md bg-accent px-3 text-[13px] font-medium text-accent-fg hover:opacity-90">New debit note</button>
          <button type="button" onClick={() => setFormKind('CREDIT')}
            className="h-8 rounded-md border border-border px-3 text-[13px] font-medium text-fg hover:bg-surface-muted">New credit note</button>
        </div>
      </div>

      <div className="flex gap-1 border-b border-border text-sm">
        {(['SALES', 'PURCHASE'] as const).map((s) => (
          <button key={s} type="button" onClick={() => setParams(s === 'SALES' ? {} : { side: 'purchase' })}
            className={`px-4 py-2 -mb-px border-b-2 ${side === s ? 'border-accent font-semibold text-fg' : 'border-transparent text-fg-muted'}`}>
            {s === 'SALES' ? 'Sales notes' : 'Purchase notes'}
          </button>
        ))}
      </div>
      <p className="text-xs text-fg-muted">
        {side === 'SALES'
          ? 'Debit note adds to sales. Credit note lessens sales.'
          : 'Debit note lessens purchases. Credit note adds to purchases.'}
      </p>

      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <thead className="bg-surface-muted text-left text-fg-muted">
            <tr>
              <th className="px-3 py-2">Date</th><th className="px-3 py-2">Number</th>
              <th className="px-3 py-2">Type</th><th className="px-3 py-2">{side === 'SALES' ? 'Customer' : 'Supplier'}</th>
              <th className="px-3 py-2 text-right">Taxable</th><th className="px-3 py-2 text-right">GST</th>
              <th className="px-3 py-2 text-right">Total</th><th className="px-3 py-2 text-right">Effect</th><th className="px-3 py-2">Print</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((n) => {
              const sign = noteEffectSign(n);
              return (
                <tr key={n.id} className="border-t border-border">
                  <td className="px-3 py-2">{n.note_date}</td>
                  <td className="px-3 py-2 font-medium"><Link to={`/notes/${n.id}`} className="text-indigo-700 hover:underline">{n.note_number}</Link></td>
                  <td className="px-3 py-2">{noteLabel(n)}</td>
                  <td className="px-3 py-2">{partyName.get(n.party_id) ?? n.party_id}</td>
                  <td className="px-3 py-2 text-right tabular-nums"><Money paise={n.taxable_paise} className="" /></td>
                  <td className="px-3 py-2 text-right tabular-nums"><Money paise={n.igst_paise + n.cgst_paise + n.sgst_paise + n.cess_paise} className="" /></td>
                  <td className="px-3 py-2 text-right tabular-nums"><Money paise={n.total_paise} className="" /></td>
                  <td className={`px-3 py-2 text-right tabular-nums ${sign > 0 ? 'text-emerald-700' : 'text-rose-600'}`}>
                    {sign > 0 ? 'Adds ' : 'Lessens '}<Money paise={n.total_paise} className="" />
                  </td>
                  <td className="px-3 py-2"><Link to={`/notes/${n.id}`} className="text-indigo-700 hover:underline">View / Print</Link></td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr><td colSpan={9} className="px-3 py-6 text-center text-fg-muted">No {side === 'SALES' ? 'sales' : 'purchase'} notes yet.</td></tr>
            )}
          </tbody>
          {rows.length > 0 && (
            <tfoot className="bg-surface-muted font-semibold">
              <tr><td colSpan={7} className="px-3 py-2 text-right">Net effect on {side === 'SALES' ? 'sales' : 'purchases'}</td>
                <td className="px-3 py-2 text-right tabular-nums"><Money paise={totals} showSign className="" /></td><td /></tr>
            </tfoot>
          )}
        </table>
      </div>

      {formKind && (
        <NoteForm
          businessId={businessId} deviceId={deviceId} side={side} kind={formKind}
          parties={side === 'SALES' ? customers ?? [] : suppliers ?? []}
          onClose={() => setFormKind(null)}
          onSaved={() => { setFormKind(null); setReload((r) => r + 1); }}
        />
      )}
    </div>
  );
}

function NoteForm({ businessId, deviceId, side, kind: initialKind, parties, onClose, onSaved }: {
  businessId: string; deviceId: string; side: NoteSide; kind: NoteKind;
  parties: Array<Customer | Supplier>; onClose: () => void; onSaved: () => void;
}) {
  const [kind, setKind] = useState<NoteKind>(initialKind);
  const [partyId, setPartyId] = useState('');
  const [date, setDate] = useState(today());
  const [number, setNumber] = useState('');
  const [originalId, setOriginalId] = useState('');
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState<FormLine[]>([blankLine()]);
  const [roundOff, setRoundOff] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const business = useLiveQuery<Business | undefined>(() => db.businesses.get(businessId), [businessId], undefined);
  const docs = useLiveQuery<Array<{ id: string; label: string }>>(async () => {
    if (!partyId) return [];
    if (side === 'SALES') {
      const inv: Invoice[] = await db.invoices.where('[business_id+customer_id]').equals([businessId, partyId]).toArray();
      return inv.filter((i) => !i.deleted_at && i.status !== 'cancelled' && i.status !== 'draft' && i.reverses_invoice_id === null)
        .map((i) => ({ id: i.id, label: `${i.invoice_number} · ${i.invoice_date}` }));
    }
    const bills: Purchase[] = await db.purchases.where('[business_id+supplier_id]').equals([businessId, partyId]).toArray();
    return bills.filter((p) => p.status !== 'cancelled' && p.status !== 'draft' && !p.reverses_purchase_id)
      .map((p) => ({ id: p.id, label: `${p.bill_number} · ${p.bill_date}` }));
  }, [businessId, partyId, side], []);

  const party = parties.find((p) => p.id === partyId);
  const interstate = !!business && !!party && isInterstate(business.state_code, party.state_code);
  const preview = lines.reduce((acc, l) => {
    const amt = parseAmount(l.amount);
    if (amt <= 0) return acc;
    const t = splitTax(amt, l.rate * 100, interstate);
    return { taxable: acc.taxable + amt, tax: acc.tax + t.cgst_paise + t.sgst_paise + t.igst_paise };
  }, { taxable: 0, tax: 0 });

  const preRound = preview.taxable + preview.tax;
  const rounding = roundOff ? roundOffToNearestRupee(preRound) : { final_paise: preRound, round_off_paise: 0 };
  const increases = (side === 'SALES') === (kind === 'DEBIT');
  const update = (i: number, patch: Partial<FormLine>) =>
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  async function save() {
    setError(null);
    setSaving(true);
    try {
      await new NoteService().createNote({
        business_id: businessId, device_id: deviceId, side, kind, party_id: partyId,
        note_date: date, note_number: number, reason, original_id: originalId || null, round_off: roundOff,
        lines: lines.map((l) => ({ description: l.description, hsn: l.hsn, amount_paise: parseAmount(l.amount), tax_rate_bps: l.rate * 100 })),
      });
      onSaved();
    } catch (e) {
      if (!(e instanceof NoteValidationError)) log.error('notes', 'create failed', { error: String(e) });
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-start justify-end bg-slate-200/60 backdrop-blur-sm" onClick={onClose}>
      <div className="h-full w-full max-w-2xl overflow-y-auto border-l border-border bg-surface shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <h2 className="text-base font-semibold text-fg">New {side === 'SALES' ? 'sales' : 'purchase'} {kind === 'DEBIT' ? 'debit' : 'credit'} note</h2>
          <button type="button" onClick={onClose} className="text-sm font-semibold">Close</button>
        </div>
        <div className="flex flex-col gap-3 px-5 py-4 text-sm">
          <div className={`rounded-md px-3 py-2 text-xs ${increases ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-800'}`}>
            This note <b>{increases ? 'adds to' : 'lessens'}</b> {side === 'SALES' ? 'sales' : 'purchases'}
            {side === 'SALES' ? (increases ? ' and increases what the customer owes.' : ' and reduces what the customer owes.')
              : (increases ? ' and increases what you owe the supplier.' : ' and reduces what you owe the supplier.')}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col"><span className="text-[12px] text-fg-muted mb-1">Type</span>
              <select className={input} value={kind} onChange={(e) => setKind(e.target.value as NoteKind)}>
                <option value="DEBIT">Debit note</option><option value="CREDIT">Credit note</option>
              </select></label>
            <label className="flex flex-col"><span className="text-[12px] text-fg-muted mb-1">Date</span>
              <input type="date" className={input} value={date} onChange={(e) => setDate(e.target.value)} /></label>
            <label className="flex flex-col"><span className="text-[12px] text-fg-muted mb-1">{side === 'SALES' ? 'Customer' : 'Supplier'}</span>
              <select className={input} value={partyId} onChange={(e) => { setPartyId(e.target.value); setOriginalId(''); }}>
                <option value="">Select…</option>
                {parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></label>
            <label className="flex flex-col"><span className="text-[12px] text-fg-muted mb-1">Note number (blank = auto)</span>
              <input className={input} value={number} onChange={(e) => setNumber(e.target.value)} placeholder="auto" /></label>
            <label className="flex flex-col col-span-2"><span className="text-[12px] text-fg-muted mb-1">Against {side === 'SALES' ? 'invoice' : 'bill'} (optional)</span>
              <select className={input} value={originalId} onChange={(e) => setOriginalId(e.target.value)} disabled={!partyId}>
                <option value="">None — standalone note</option>
                {(docs ?? []).map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
              </select></label>
            <label className="flex flex-col col-span-2"><span className="text-[12px] text-fg-muted mb-1">Reason</span>
              <input className={input} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Rate difference, discount, extra freight" /></label>
          </div>

          <div className="font-medium text-fg mt-1">Lines {party && <span className="text-xs font-normal text-fg-muted">({interstate ? 'IGST — interstate' : 'CGST + SGST — same state'})</span>}</div>
          {lines.map((l, i) => (
            <div key={i} className="grid grid-cols-12 gap-2 items-end">
              <input className={`${input} col-span-5`} placeholder="Description" value={l.description} onChange={(e) => update(i, { description: e.target.value })} />
              <input className={`${input} col-span-2`} placeholder="HSN" value={l.hsn} onChange={(e) => update(i, { hsn: e.target.value })} />
              <input className={`${input} col-span-2 text-right`} placeholder="Amount ₹" inputMode="decimal" value={l.amount} onChange={(e) => update(i, { amount: e.target.value })} />
              <select className={`${input} col-span-2`} value={l.rate} onChange={(e) => update(i, { rate: Number(e.target.value) })}>
                {GST_SLABS.map((s) => <option key={s} value={s}>{s}%</option>)}
              </select>
              <button type="button" className="col-span-1 text-rose-600 disabled:opacity-30" disabled={lines.length === 1}
                onClick={() => setLines((ls) => ls.filter((_, idx) => idx !== i))} aria-label="Remove line">✕</button>
            </div>
          ))}
          <button type="button" className="self-start text-[13px] text-accent" onClick={() => setLines((ls) => [...ls, blankLine()])}>+ Add line</button>

          <div className="mt-2 rounded-md border border-border p-3 text-right text-[13px]">
            <div>Taxable: <Money paise={preview.taxable} className="" /></div>
            <div>GST: <Money paise={preview.tax} className="" /></div>
            <label className="flex items-center justify-end gap-2 py-1 text-[12px] text-fg-muted">
              <input type="checkbox" checked={roundOff} onChange={(e) => setRoundOff(e.target.checked)} />
              Round off to nearest rupee
            </label>
            {rounding.round_off_paise !== 0 && (
              <div>Round off: <Money paise={rounding.round_off_paise} showSign className="" /></div>
            )}
            <div className="font-semibold">Total: <Money paise={rounding.final_paise} className="" /></div>
          </div>
          {error && <div className="rounded-md bg-rose-50 px-3 py-2 text-rose-700">{error}</div>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="h-8 rounded-md border border-border px-3 text-[13px]">Cancel</button>
            <button type="button" onClick={() => void save()} disabled={saving || !partyId}
              className="h-8 rounded-md bg-accent px-3 text-[13px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save note'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
