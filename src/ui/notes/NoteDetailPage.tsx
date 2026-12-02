import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { db } from '../../db';
import type { Business, Customer, GstNote, GstNoteLine, Supplier } from '../../db/types';
import { noteEffectSign, noteLabel, noteSideOf } from '../../domain/NoteService';
import { amountInWords } from '../invoices/InvoicePrint';
import { buildCustomerRows, buildSupplierRows, tsCompare } from '../parties/PartyLedgerPage';
import Money from '../components/Money';

interface Loaded {
  note: GstNote;
  business: Business | null;
  party: Customer | Supplier | null;
  originalNumber: string | null;
  reason: string;
  lines: GstNoteLine[];
  /** Party running balance (positive = they owe you / you owe them) before and after this note, and now. */
  balance: { before: number; after: number; current: number } | null;
}

function Balance({ paise, sales }: { paise: number; sales: boolean }) {
  if (paise === 0) return <span>Nil</span>;
  const owedToYou = sales ? paise > 0 : paise < 0;
  return (
    <span>
      <Money paise={Math.abs(paise)} className="" /> {owedToYou ? '(they owe you)' : '(you owe them)'}
    </span>
  );
}

/**
 * Party balance from the same rows the party ledger shows, so the two always
 * agree. Positive = customer owes you (sales) / you owe the supplier (purchase).
 */
async function partyBalance(
  note: GstNote,
  party: Customer | Supplier | null,
): Promise<Loaded['balance']> {
  if (!party) return null;
  const biz = note.business_id;
  const sales = note.direction === 'OUTWARD';
  const notes = await db.gst_notes.where('business_id').equals(biz)
    .filter((n) => n.direction === note.direction && n.party_id === note.party_id).toArray();
  const advs = await db.advances.where('business_id').equals(biz)
    .filter((a) => a.party_type === (sales ? 'customer' : 'supplier') && a.party_id === note.party_id).toArray();
  const rows = sales
    ? buildCustomerRows(
        party as Customer,
        await db.invoices.where('[business_id+customer_id]').equals([biz, note.party_id]).toArray(),
        await db.sales_returns.where('[business_id+customer_id]').equals([biz, note.party_id]).toArray(),
        await db.payments.where('business_id').equals(biz).filter((p) => p.party_id === note.party_id && p.party_type === 'customer').toArray(),
        advs, notes)
    : buildSupplierRows(
        party as Supplier,
        await db.purchases.where('[business_id+supplier_id]').equals([biz, note.party_id]).toArray(),
        await db.payments.where('[business_id+direction]').equals([biz, 'out']).filter((p) => p.party_id === note.party_id && p.party_type === 'supplier').toArray(),
        advs, notes);
  const sorted = [...rows].sort(tsCompare);
  let bal = party.opening_balance_paise ?? 0;
  let after: number | null = null;
  for (const r of sorted) {
    bal += r.debit_paise - r.credit_paise;
    if (after === null && r.ref === note.note_number && r.date === note.note_date
      && (r.kind === 'debit_note' || r.kind === 'credit_note')) after = bal;
  }
  const current = bal;
  const effect = (note.note_type === 'DEBIT_NOTE' ? 1 : -1) * note.total_paise;
  const afterBal = after ?? current;
  return { before: afterBal - effect, after: afterBal, current };
}

export default function NoteDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (!id) return;
        const note = await db.gst_notes.get(id);
        if (!note) throw new Error(`Note not found: ${id}`);
        const sales = note.direction === 'OUTWARD';
        const [business, party, entry] = await Promise.all([
          db.businesses.get(note.business_id),
          sales ? db.customers.get(note.party_id) : db.suppliers.get(note.party_id),
          db.journal_entries.where('[business_id+ref_type+ref_id]').equals([note.business_id, 'adjustment', note.id]).first(),
        ]);
        let originalNumber: string | null = null;
        if (note.original_source_entity_id) {
          if (note.original_source_entity_type === 'INVOICE') {
            originalNumber = (await db.invoices.get(note.original_source_entity_id))?.invoice_number ?? null;
          } else if (note.original_source_entity_type === 'PURCHASE') {
            originalNumber = (await db.purchases.get(note.original_source_entity_id))?.bill_number ?? null;
          }
        }
        // The reason is stored in the journal narration: "<label>: <reason>".
        const narration = entry?.narration ?? '';
        const reason = narration.includes(': ') ? narration.slice(narration.indexOf(': ') + 2) : '';
        let lines: GstNoteLine[] = [];
        try { lines = JSON.parse(note.lines_json); } catch { lines = []; }
        const balance = await partyBalance(note, party ?? null);
        if (!cancelled) setData({ note, business: business ?? null, party: party ?? null, originalNumber, reason, lines, balance });
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [id]);

  if (error) return <div className="p-6 text-rose-600">{error}</div>;
  if (!data) return <div className="p-6 text-slate-500">Loading...</div>;
  const { note, business, party, originalNumber, reason, lines, balance } = data;
  const sales = noteSideOf(note) === 'SALES';
  const title = `${noteLabel(note)}${sales ? '' : ' (Purchase)'}`;
  const intra = note.is_interstate === 0;
  const adds = noteEffectSign(note) === 1;
  const partyAddress = party ? ('billing_address' in party ? party.billing_address : party.address) : '';
  const bizName = business?.legal_name || business?.name || 'Business';

  return (
    <>
      <style>{`
        @media print {
          .no-print { display: none !important; }
          @page { size: A4; margin: 10mm; }
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .note-print-root { max-width: none !important; margin: 0 !important; padding: 0 !important; font-size: 11px !important; }
          .note-print-root table { font-size: 10px !important; }
        }
        .note-print-root table { width: 100%; border-collapse: collapse; }
        .note-print-root th, .note-print-root td { border: 1px solid #3d414d; padding: 4px 6px; }
        .note-print-root th { background: #f1f5f9; text-align: left; }
        .note-print-root .num { text-align: right; font-variant-numeric: tabular-nums; }
      `}</style>
      <div className="note-print-root max-w-4xl mx-auto p-4 bg-white text-[12px] text-slate-900">
        <div className="no-print flex items-center justify-between mb-4">
          <Link to={sales ? '/notes' : '/notes?side=purchase'} className="text-sm text-indigo-700 hover:underline">← Back to notes</Link>
          <button type="button" onClick={() => window.print()}
            className="bg-indigo-600 text-white text-sm rounded px-3 py-1.5 hover:bg-indigo-700">
            Print / Save PDF
          </button>
        </div>

        <div className="border border-[#3d414d]">
          <div className="border-b border-[#3d414d] py-2 text-center text-lg font-bold">{title}</div>
          <div className="grid grid-cols-2 gap-3 border-b border-[#3d414d] p-2 leading-5">
            <div>
              <div className="text-xl font-bold uppercase">{bizName}</div>
              <div>{[business?.address_line1, business?.address_line2, business?.city, business?.pincode].filter(Boolean).join(', ')}</div>
              {business?.phone && <div>Phone: {business.phone}</div>}
              {business?.state && <div>State: {business.state_code ? `${business.state_code}-` : ''}{business.state}</div>}
            </div>
            <div>
              {business?.gstin && <div><strong>GSTIN:</strong> {business.gstin}</div>}
              {business?.pan && <div><strong>PAN:</strong> {business.pan}</div>}
            </div>
          </div>

          <table>
            <thead><tr><th>{sales ? 'Issued To (Customer)' : 'Supplier'}</th><th>Note Details</th></tr></thead>
            <tbody><tr>
              <td className="leading-5 align-top">
                <strong>{party?.name ?? '—'}</strong><br />
                {partyAddress && <>{partyAddress}<br /></>}
                {party?.phone && <>Contact No: {party.phone}<br /></>}
                {party?.gstin && <>GSTIN: {party.gstin}<br /></>}
                {party?.state && <>State: {party.state_code ? `${party.state_code}-` : ''}{party.state}</>}
              </td>
              <td className="leading-5 align-top">
                <div><strong>{noteLabel(note)} No:</strong> {note.note_number}</div>
                <div><strong>Date:</strong> {note.note_date}</div>
                {originalNumber && <div><strong>Against {sales ? 'Invoice' : 'Bill'}:</strong> {originalNumber}</div>}
                <div><strong>Place of Supply:</strong> {note.place_of_supply || '—'}</div>
                {reason && <div><strong>Reason:</strong> {reason}</div>}
              </td>
            </tr></tbody>
          </table>

          <table>
            <thead>
              <tr>
                <th>#</th><th>Description</th><th>HSN</th><th className="num">Taxable</th><th className="num">Rate</th>
                {intra ? <><th className="num">CGST</th><th className="num">SGST</th></> : <th className="num">IGST</th>}
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.line_no}</td><td>{l.description}</td><td>{l.hsn || '—'}</td>
                  <td className="num"><Money paise={l.taxable_paise} className="" /></td>
                  <td className="num">{(l.tax_rate_bps / 100).toFixed(2)}%</td>
                  {intra
                    ? <><td className="num"><Money paise={l.cgst_paise} className="" /></td><td className="num"><Money paise={l.sgst_paise} className="" /></td></>
                    : <td className="num"><Money paise={l.igst_paise} className="" /></td>}
                  <td className="num"><Money paise={l.line_total_paise} className="" /></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-bold">
                <td colSpan={3} className="num">Total</td>
                <td className="num"><Money paise={note.taxable_paise} className="" /></td>
                <td />
                {intra
                  ? <><td className="num"><Money paise={note.cgst_paise} className="" /></td><td className="num"><Money paise={note.sgst_paise} className="" /></td></>
                  : <td className="num"><Money paise={note.igst_paise} className="" /></td>}
                <td className="num"><Money paise={note.pre_round_total_paise} className="" /></td>
              </tr>
              {note.round_off_paise !== 0 && (
                <tr>
                  <td colSpan={intra ? 7 : 6} className="num">Round Off</td>
                  <td className="num"><Money paise={note.round_off_paise} showSign className="" /></td>
                </tr>
              )}
              <tr className="font-bold">
                <td colSpan={intra ? 7 : 6} className="num">Grand Total</td>
                <td className="num"><Money paise={note.total_paise} className="" /></td>
              </tr>
            </tfoot>
          </table>

          {balance && (
            <table>
              <thead><tr><th colSpan={2}>{sales ? 'Customer' : 'Supplier'} account balance</th></tr></thead>
              <tbody>
                <tr><td>Balance before this note</td><td className="num"><Balance paise={balance.before} sales={sales} /></td></tr>
                <tr><td>{noteLabel(note)} {adds ? '(+)' : '(−)'}</td><td className="num"><Money paise={note.total_paise} className="" /></td></tr>
                <tr className="font-bold"><td>Balance after this note</td><td className="num"><Balance paise={balance.after} sales={sales} /></td></tr>
                {balance.current !== balance.after && (
                  <tr className="font-bold"><td>Total remaining balance (today)</td><td className="num"><Balance paise={balance.current} sales={sales} /></td></tr>
                )}
              </tbody>
            </table>
          )}

          <div className="grid grid-cols-2 gap-3 p-2">
            <div>
              <div className="font-semibold">Amount in Words:</div>
              <div className="break-words">{amountInWords(note.total_paise)}</div>
              <div className="mt-2 text-slate-600">
                This {noteLabel(note).toLowerCase()} {adds ? 'increases' : 'reduces'} the amount {sales ? 'receivable from the customer' : 'payable to the supplier'}.
              </div>
            </div>
            <div className="border border-[#3d414d] min-h-28 p-2 text-center">
              <strong>For {bizName}:</strong>
              <div className="h-16" />
              <div className="border-t border-[#3d414d] pt-1">Authorized Signatory</div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
