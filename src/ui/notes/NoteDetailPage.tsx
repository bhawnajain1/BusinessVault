import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { db } from '../../db';
import type { Business, Customer, GstNote, GstNoteLine, Supplier } from '../../db/types';
import { noteEffectSign, noteLabel, noteSideOf } from '../../domain/NoteService';
import { amountInWords } from '../invoices/InvoicePrint';
import Money from '../components/Money';

interface Loaded {
  note: GstNote;
  business: Business | null;
  party: Customer | Supplier | null;
  originalNumber: string | null;
  reason: string;
  lines: GstNoteLine[];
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
        if (!cancelled) setData({ note, business: business ?? null, party: party ?? null, originalNumber, reason, lines });
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [id]);

  if (error) return <div className="p-6 text-rose-600">{error}</div>;
  if (!data) return <div className="p-6 text-slate-500">Loading...</div>;
  const { note, business, party, originalNumber, reason, lines } = data;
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
                <td className="num"><Money paise={note.total_paise} className="" /></td>
              </tr>
            </tfoot>
          </table>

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
