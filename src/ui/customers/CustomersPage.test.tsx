import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { db } from '../../db';
import type { Customer, Invoice } from '../../db/types';
import CustomersPage from './CustomersPage';

vi.mock('../hooks/useActiveBusiness', () => ({
  useActiveBusiness: () => ({ businessId: 'cust-test', deviceId: 'device-test', loading: false }),
}));

const customer = {
  id: 'cust-1', business_id: 'cust-test', name: 'Test Customer',
  phone: '', email: '', gstin: null, address: '', state: '', state_code: '',
  opening_balance_paise: 100000, credit_limit_paise: 0, notes: '', active: 1,
  created_at: '', updated_at: '', entity_version: 1,
} as unknown as Customer;

function invoice(id: string, total: number, extra: Partial<Invoice> = {}): Invoice {
  return {
    id, business_id: 'cust-test', invoice_number: id, invoice_date: '2026-11-01',
    due_date: '2099-01-01', customer_id: customer.id, total_paise: total,
    status: 'issued', created_at: '', updated_at: '', entity_version: 1, ...extra,
  } as unknown as Invoice;
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  await db.customers.add(customer);
});
afterEach(cleanup);

it('leaves deleted invoices out of Total Sales, Receivable and Total Due', async () => {
  await db.invoices.bulkAdd([
    invoice('inv-live', 50000),
    invoice('inv-deleted', 82000, { deleted_at: '2026-11-02T12:44:36.011Z' }),
  ]);
  render(<MemoryRouter initialEntries={['/customers']}><CustomersPage /></MemoryRouter>);
  const name = await screen.findByText('Test Customer');
  // 500.00 live invoice + 1,000.00 opening balance = 1,500.00; the deleted 820.00 must not count.
  await waitFor(() => expect(name.closest('tr')?.textContent).toContain('₹1,500.00'));
  const rowText = name.closest('tr')!.textContent!;
  expect(rowText).toContain('₹500.00');
  expect(rowText).not.toContain('₹1,320.00');
  expect(rowText).not.toContain('₹2,320.00');
});
