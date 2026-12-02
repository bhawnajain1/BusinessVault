import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { db } from '../../db';
import { seedChartOfAccounts } from '../../domain/coa';
import { NoteService } from '../../domain/NoteService';
import NoteDetailPage from './NoteDetailPage';
import NotesPage from './NotesPage';

vi.mock('../hooks/useActiveBusiness', () => ({ useActiveBusiness: () => ({ businessId: 'biz-n', deviceId: 'dev-n', loading: false, error: null }) }));

const BIZ = 'biz-n';
beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
  await db.table('businesses').put({ id: BIZ, name: 'Acme Traders', legal_name: 'Acme Traders Pvt Ltd', state_code: '27', gstin: '27ABCDE1234F1Z5' });
  await db.table('customers').put({ id: 'c1', business_id: BIZ, name: 'Rahul Stores', state_code: '27', billing_address: '12 MG Road', gstin: '' });
  await db.table('suppliers').put({ id: 's1', business_id: BIZ, name: 'Sharma Supplies', state_code: '29', address: '5 Ring Road' });
  await seedChartOfAccounts(BIZ, { db: db as never, deviceId: 'dev-n' });
});
afterEach(cleanup);

function renderAt(path: string) {
  render(<MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/notes" element={<NotesPage />} />
      <Route path="/notes/:id" element={<NoteDetailPage />} />
    </Routes>
  </MemoryRouter>);
}

describe('NoteDetailPage balance and round off', () => {
  it('shows Round Off, Grand Total and the party balance before/after the note', async () => {
    await db.table('customers').update('c1', { opening_balance_paise: 50000 });
    const note = await new NoteService({ db: db as never }).createNote({
      business_id: BIZ, device_id: 'dev-n', side: 'SALES', kind: 'DEBIT', party_id: 'c1', note_date: '2026-12-02',
      reason: 'Rate revision', lines: [{ description: 'Freight', amount_paise: 10050, tax_rate_bps: 1800 }],
    });
    renderAt(`/notes/${note.id}`);
    expect(await screen.findByText('Round Off')).toBeTruthy();
    expect(screen.getByText('Grand Total')).toBeTruthy();
    expect(screen.getByText('+₹0.41')).toBeTruthy();
    expect(await screen.findByText('Balance before this note')).toBeTruthy();
    // 500.00 opening -> 619.00 after the 119.00 rounded debit note
    expect(screen.getByText(/₹500\.00/)).toBeTruthy();
    expect(screen.getByText('Balance after this note').closest('tr')?.textContent).toContain('₹619.00');
    expect(screen.getByText('Balance after this note').closest('tr')?.textContent).toContain('they owe you');
  });

  it('purchase debit note lowers what you owe the supplier', async () => {
    await db.table('suppliers').update('s1', { opening_balance_paise: 100000 });
    const note = await new NoteService({ db: db as never }).createNote({
      business_id: BIZ, device_id: 'dev-n', side: 'PURCHASE', kind: 'DEBIT', party_id: 's1', note_date: '2026-12-02',
      reason: 'Short supply', lines: [{ description: 'Widgets short', amount_paise: 10000, tax_rate_bps: 1800 }],
    });
    renderAt(`/notes/${note.id}`);
    const row = (await screen.findByText('Balance after this note')).closest('tr');
    expect(row?.textContent).toContain('₹882.00'); // 1000.00 - 118.00
    expect(row?.textContent).toContain('you owe them');
  });
});

describe('NoteDetailPage', () => {
  it('shows a sales debit note with a working Print button', async () => {
    const note = await new NoteService({ db: db as never }).createNote({
      business_id: BIZ, device_id: 'dev-n', side: 'SALES', kind: 'DEBIT', party_id: 'c1', note_date: '2026-12-02',
      reason: 'Rate revision', lines: [{ description: 'Freight difference', hsn: '9965', amount_paise: 10000, tax_rate_bps: 1800 }],
    });
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    renderAt(`/notes/${note.id}`);
    expect(await screen.findByText('Debit Note')).toBeTruthy();
    expect(screen.getByText('Rahul Stores')).toBeTruthy();
    expect(screen.getByText('Freight difference')).toBeTruthy();
    expect(screen.getByText(/Rate revision/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Print/ }));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('renders a purchase note with IGST (interstate) and is reachable from the list', async () => {
    await new NoteService({ db: db as never }).createNote({
      business_id: BIZ, device_id: 'dev-n', side: 'PURCHASE', kind: 'DEBIT', party_id: 's1', note_date: '2026-12-02',
      reason: 'Short supply', lines: [{ description: 'Widgets short', amount_paise: 10000, tax_rate_bps: 1800 }],
    });
    renderAt('/notes?side=purchase');
    const link = await screen.findByRole('link', { name: 'PDN-000001' });
    fireEvent.click(link);
    await waitFor(() => expect(screen.getByText('Debit Note (Purchase)')).toBeTruthy());
    expect(screen.getByText('Sharma Supplies')).toBeTruthy();
    expect(screen.getByText('IGST')).toBeTruthy();
  });
});
