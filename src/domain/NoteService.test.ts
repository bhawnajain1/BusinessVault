import { describe, expect, it, beforeEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BusinessVaultDB } from '../db/database';
import { seedChartOfAccounts } from './coa';
import { NoteService, noteKindOf, noteLabel, noteEffectSign, NoteValidationError } from './NoteService';
import type { GstNote } from '../db/types';

const BIZ = 'biz-n';
const DEV = 'dev-n';

async function setup() {
  const db = new BusinessVaultDB('bv-note-' + Math.random().toString(36).slice(2));
  await db.businesses.add({ id: BIZ, name: 'B', state_code: '27' } as never);
  await db.customers.add({ id: 'c1', business_id: BIZ, name: 'C', state_code: '27' } as never);
  await db.customers.add({ id: 'c2', business_id: BIZ, name: 'C2', state_code: '29' } as never);
  await db.suppliers.add({ id: 's1', business_id: BIZ, name: 'S', state_code: '27' } as never);
  await seedChartOfAccounts(BIZ, { db, deviceId: DEV });
  return { db, svc: new NoteService({ db, now: () => '2026-08-20T00:00:00.000Z' }) };
}

async function balances(db: BusinessVaultDB) {
  const accts = await db.accounts.where('business_id').equals(BIZ).toArray();
  const lines = await db.journal_lines.where('business_id').equals(BIZ).toArray();
  const out: Record<string, number> = {};
  for (const l of lines) {
    const code = accts.find((a) => a.id === l.account_id)!.code;
    out[code] = (out[code] ?? 0) + l.debit_paise - l.credit_paise;
  }
  return out;
}

const line = { description: 'Price revision', amount_paise: 10000, tax_rate_bps: 1800 };

describe('NoteService', () => {
  beforeEach(() => { globalThis.indexedDB = new IDBFactory(); });

  it('sales debit note ADDS to sales (Dr AR, Cr Sales + Output GST)', async () => {
    const { db, svc } = await setup();
    const n = await svc.createNote({ business_id: BIZ, device_id: DEV, side: 'SALES', kind: 'DEBIT',
      party_id: 'c1', note_date: '2026-08-20', reason: 'Rate increase', lines: [line] });
    expect(n.note_number).toBe('DN-000001');
    expect(n.total_paise).toBe(11800);
    expect(noteLabel(n)).toBe('Debit Note');
    expect(noteEffectSign(n)).toBe(1);
    expect(await balances(db)).toMatchObject({ '1200': 11800, '4000': -10000, '2210': -900, '2220': -900 });
  });

  it('sales credit note LESSENS sales (interstate uses IGST)', async () => {
    const { db, svc } = await setup();
    const n = await svc.createNote({ business_id: BIZ, device_id: DEV, side: 'SALES', kind: 'CREDIT',
      party_id: 'c2', note_date: '2026-08-20', reason: 'Discount', lines: [line] });
    expect(n.note_number).toBe('CN-000001');
    expect(n.igst_paise).toBe(1800);
    expect(noteEffectSign(n)).toBe(-1);
    expect(await balances(db)).toMatchObject({ '1200': -11800, '4000': 10000, '2230': 1800 });
  });

  it('purchase debit note LESSENS purchases; purchase credit note ADDS', async () => {
    const { db, svc } = await setup();
    const d = await svc.createNote({ business_id: BIZ, device_id: DEV, side: 'PURCHASE', kind: 'DEBIT',
      party_id: 's1', note_date: '2026-08-20', reason: 'Short supply', lines: [line] });
    expect(noteKindOf(d)).toBe('DEBIT');
    expect(d.direction).toBe('INWARD');
    expect(d.note_type).toBe('CREDIT_NOTE'); // GST engine sign: reduces inward supplies
    expect(noteEffectSign(d)).toBe(-1);
    expect(await balances(db)).toMatchObject({ '2010': 11800, '5010': -10000, '1310': -900, '1320': -900 });
    const c = await svc.createNote({ business_id: BIZ, device_id: DEV, side: 'PURCHASE', kind: 'CREDIT',
      party_id: 's1', note_date: '2026-08-21', reason: 'Extra charge', lines: [line] });
    expect(noteKindOf(c)).toBe('CREDIT');
    expect(noteEffectSign(c)).toBe(1);
    expect(await balances(db)).toMatchObject({ '2010': 0, '5010': 0 });
  });

  it('rejects duplicate numbers, bad amounts and foreign parties; emits restorable events', async () => {
    const { db, svc } = await setup();
    const base = { business_id: BIZ, device_id: DEV, side: 'SALES' as const, kind: 'DEBIT' as const,
      party_id: 'c1', note_date: '2026-08-20', reason: 'x', lines: [line], note_number: 'DN-X' };
    await svc.createNote(base);
    await expect(svc.createNote(base)).rejects.toBeInstanceOf(NoteValidationError);
    await expect(svc.createNote({ ...base, note_number: 'Z', lines: [{ ...line, amount_paise: 0 }] }))
      .rejects.toBeInstanceOf(NoteValidationError);
    await expect(svc.createNote({ ...base, note_number: 'Y', party_id: 's1' }))
      .rejects.toBeInstanceOf(NoteValidationError);
    const types = (await db.sync_events.toArray()).map((e) => e.entity_type);
    expect(types).toEqual(expect.arrayContaining(['gst_note', 'journal_entry', 'journal_line']));
    expect(await db.gst_notes.count()).toBe(1);
    const stored = (await db.gst_notes.toArray())[0] as GstNote;
    expect(JSON.parse(stored.lines_json)).toHaveLength(1);
  });
});

describe('round off', () => {
  beforeEach(() => { globalThis.indexedDB = new IDBFactory(); });

  it('rounds the total to the nearest rupee and balances the journal via Round Off', async () => {
    const { db, svc } = await setup();
    const base = { business_id: BIZ, device_id: DEV, side: 'SALES' as const, kind: 'DEBIT' as const, party_id: 'c1',
      note_date: '2026-08-20', reason: 'r', lines: [{ description: 'x', amount_paise: 10050, tax_rate_bps: 1800 }] };
    const n = await svc.createNote(base); // 10050 + 1809 = 11859 -> 11900
    expect(n.pre_round_total_paise).toBe(11859);
    expect(n.round_off_paise).toBe(41);
    expect(n.total_paise).toBe(11900);
    expect(await balances(db)).toMatchObject({ '1200': 11900, '4000': -10050, '4900': -41 });
    const down = await svc.createNote({ ...base, kind: 'CREDIT', lines: [{ description: 'x', amount_paise: 10010, tax_rate_bps: 1800 }] }); // 10010+1802=11812 -> 11800
    expect(down.round_off_paise).toBe(-12);
    expect(down.total_paise).toBe(11800);
    const exact = await svc.createNote({ ...base, kind: 'DEBIT', round_off: false, note_number: 'DN-RAW' });
    expect(exact.round_off_paise).toBe(0);
    expect(exact.total_paise).toBe(11859);
    const lines = await db.journal_lines.toArray();
    const bal = lines.reduce((s, l) => s + l.debit_paise - l.credit_paise, 0);
    expect(bal).toBe(0);
  });

  it('purchase notes round off too and stay balanced', async () => {
    const { db, svc } = await setup();
    const n = await svc.createNote({ business_id: BIZ, device_id: DEV, side: 'PURCHASE', kind: 'DEBIT', party_id: 's1',
      note_date: '2026-08-20', reason: 'r', lines: [{ description: 'x', amount_paise: 10050, tax_rate_bps: 1800 }] });
    expect(n.total_paise).toBe(11900);
    const lines = await db.journal_lines.toArray();
    expect(lines.reduce((s, l) => s + l.debit_paise - l.credit_paise, 0)).toBe(0);
    expect((await balances(db))['2010']).toBe(11900);
  });
});

describe('balances include notes', () => {
  beforeEach(() => { globalThis.indexedDB = new IDBFactory(); });

  it('receivables/payables fold in net debit/credit notes', async () => {
    const { computeReceivables, computePayables } = await import('./partyLedger');
    const { svc, db } = await setup();
    const mk = (side: 'SALES' | 'PURCHASE', kind: 'DEBIT' | 'CREDIT', party: string, amt: number) =>
      svc.createNote({ business_id: BIZ, device_id: DEV, side, kind, party_id: party, note_date: '2026-08-20',
        reason: 'r', lines: [{ description: 'x', amount_paise: amt, tax_rate_bps: 0 }] });
    await mk('SALES', 'DEBIT', 'c1', 10000);   // customer owes +100
    await mk('SALES', 'CREDIT', 'c1', 3000);   // -30
    await mk('PURCHASE', 'CREDIT', 's1', 5000); // adds: we owe +50
    await mk('PURCHASE', 'DEBIT', 's1', 8000);  // lessens: -80 => supplier credit 30
    const notes = await db.gst_notes.toArray();
    const ar = computeReceivables([], '2026-12-31', [], [], [], notes);
    expect(ar.perCustomer.find((c) => c.customer_id === 'c1')?.outstanding_paise).toBe(7000);
    const ap = computePayables([], '2026-12-31', [], [], notes);
    const sup = ap.perSupplier.find((s) => s.supplier_id === 's1')!;
    expect(sup.outstanding_paise).toBe(0);
    expect(sup.advance_paise).toBe(3000);
  });
});
