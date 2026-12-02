import { describe, expect, it } from 'vitest';
import { buildCustomerRows, buildSupplierRows } from './PartyLedgerPage';
import type { GstNote } from '../../db/types';

const note = (over: Partial<GstNote>): GstNote => ({
  id: 'n', business_id: 'b', direction: 'OUTWARD', note_type: 'DEBIT_NOTE', note_number: 'N-1',
  note_date: '2026-12-02', party_id: 'p', place_of_supply: '27', is_interstate: 0, lines_json: '[]',
  taxable_paise: 10000, igst_paise: 0, cgst_paise: 900, sgst_paise: 900, cess_paise: 0,
  pre_round_total_paise: 11800, round_off_paise: 0, total_paise: 11800,
  created_at: '', updated_at: '', entity_version: 1, ...over,
});

describe('party ledger includes debit/credit notes', () => {
  it('customer: sales debit note raises balance, sales credit note lowers it', () => {
    const rows = buildCustomerRows(null, [], [], [], [], [
      note({ note_number: 'DN-1' }),
      note({ note_number: 'CN-1', note_type: 'CREDIT_NOTE', total_paise: 5000 }),
    ]);
    expect(rows.find((r) => r.ref === 'DN-1')).toMatchObject({ kind: 'debit_note', debit_paise: 11800, credit_paise: 0 });
    expect(rows.find((r) => r.ref === 'CN-1')).toMatchObject({ kind: 'credit_note', debit_paise: 0, credit_paise: 5000 });
  });

  it('supplier: purchase debit note lessens what we owe, purchase credit note adds', () => {
    const rows = buildSupplierRows(null, [], [], [], [
      note({ direction: 'INWARD', note_type: 'CREDIT_NOTE', note_number: 'PDN-1' }), // user "debit": lessens
      note({ direction: 'INWARD', note_type: 'DEBIT_NOTE', note_number: 'PCN-1', total_paise: 3000 }), // user "credit": adds
    ]);
    expect(rows.find((r) => r.ref === 'PDN-1')).toMatchObject({ kind: 'debit_note', debit_paise: 0, credit_paise: 11800 });
    expect(rows.find((r) => r.ref === 'PCN-1')).toMatchObject({ kind: 'credit_note', debit_paise: 3000, credit_paise: 0 });
  });
});
