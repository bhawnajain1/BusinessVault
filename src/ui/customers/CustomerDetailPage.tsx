import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ulid } from 'ulid';
import { db } from '../../db';
import type {
  Account,
  Advance,
  Customer,
  Invoice,
  Payment,
  PaymentMethod,
  GstNote,
  SalesReturn,
} from '../../db/types';
import { useActiveBusiness } from '../hooks/useActiveBusiness';
import {
  buildPaymentReminderMessage,
  buildReminderSmsUrl,
  buildReminderWhatsAppUrl,
  toReminderPhone,
} from '../../domain/paymentReminder';
import { PaymentService } from '../../domain/PaymentService';
import { SYSTEM_ACCOUNT_CODES } from '../../domain/coa';
import Money from '../components/Money';
import { streamCsvExport } from '../../csv/streamCsvExport';
import { DateTimeCell } from '../components/DateTime';

type Tab = 'invoices' | 'payments' | 'statement';
type InvoiceSortKey =
  | 'invoice_number'
  | 'invoice_date'
  | 'due_date'
  | 'total_paise'
  | 'paid_paise'
  | 'outstanding_paise'
  | 'dyn_status';

interface InvoiceRow {
  inv: Invoice;
  paid_paise: number;
  outstanding_paise: number;
  dyn_status: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | 'OVERDUE' | 'CANCELLED';
}

const METHODS: PaymentMethod[] = ['cash', 'upi', 'bank', 'cheque', 'card'];

function todayYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

function fmtDateShort(ymd: string): string {
  if (!ymd || ymd.length < 10) return ymd;
  const [y, m, d] = ymd.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

// Derived outstanding for a single invoice, ignoring cached invoice.paid_paise.
// paid = SUM of payment_allocations targeting this invoice.
// credit_note reductions come from Invoice.reverses_invoice_id === inv.id.
function deriveInvoice(
  inv: Invoice,
  payments: Payment[],
  creditNotesForThis: Invoice[],
  advances: Advance[],
  asOfYmd: string,
): InvoiceRow {
  let paid = 0;
  for (const p of payments) {
    for (const a of p.allocations) {
      if (a.invoice_id === inv.id) paid += a.amount_paise;
    }
  }
  for (const adv of advances) {
    for (const app of adv.applications) {
      if (app.invoice_id === inv.id) paid += app.amount_paise;
    }
  }
  const creditReduction = creditNotesForThis.reduce(
    (s, cn) => s + Math.abs(cn.total_paise),
    0,
  );
  const grossOutstanding = inv.total_paise - paid - creditReduction;
  const outstanding = Math.max(0, grossOutstanding);
  let dyn: InvoiceRow['dyn_status'];
  if (inv.status === 'cancelled') dyn = 'CANCELLED';
  else if (outstanding === 0) dyn = 'PAID';
  else if (outstanding < inv.total_paise) dyn = 'PARTIALLY_PAID';
  else if (inv.due_date && asOfYmd > inv.due_date) dyn = 'OVERDUE';
  else dyn = 'UNPAID';
  return { inv, paid_paise: paid, outstanding_paise: outstanding, dyn_status: dyn };
}

// Statement rows sorted chronologically. Same shape as PartyLedgerPage but
// scoped to a single customer and inline (no CSV — the party-ledger route
// handles the export).
interface StatementRow {
  date: string;
  transaction: string;
  debit_paise: number;
  credit_paise: number;
}

export function buildStatement(
  invoices: Invoice[],
  salesReturns: SalesReturn[],
  payments: Payment[],
  advances: Advance[],
  notes: GstNote[] = [],
): StatementRow[] {
  const out: StatementRow[] = [];
  const paymentJournalIds = new Set(
    payments.filter((pay) => !pay.deleted_at && pay.journal_entry_id).map((pay) => pay.journal_entry_id),
  );
  for (const inv of invoices) {
    if (
      inv.status === 'draft' ||
      inv.deleted_at ||
      inv.reversed_by_invoice_id
    ) continue;
    if (inv.reverses_invoice_id) {
      out.push({
        date: inv.invoice_date,
        transaction: `Credit Note ${inv.invoice_number}`,
        debit_paise: 0,
        credit_paise: Math.abs(inv.total_paise),
      });
    } else {
      out.push({
        date: inv.invoice_date,
        transaction: `Invoice ${inv.invoice_number}`,
        debit_paise: inv.total_paise,
        credit_paise: 0,
      });
    }
  }
  for (const sr of salesReturns) {
    if (sr.status !== 'posted' || sr.deleted_at || sr.total_paise <= 0) continue;
    out.push({
      date: sr.return_date,
      transaction: `Sales return ${sr.return_number}`,
      debit_paise: 0,
      credit_paise: sr.total_paise,
    });
  }
  for (const pay of payments) {
    if (pay.deleted_at) continue;
    out.push({
      date: pay.payment_date,
      transaction: `Payment ${pay.payment_number}${pay.method ? ` (${pay.method})` : ''}`,
      debit_paise: pay.direction === 'out' ? Math.abs(pay.amount_paise) : 0,
      credit_paise: pay.direction === 'out' ? 0 : pay.amount_paise,
    });
  }
  for (const adv of advances) {
    if (adv.deleted_at || adv.amount_paise <= 0) continue;
    // Payments already show the receipt/payment amount. Their matching
    // advance is the accounting destination for that same money, not another
    // customer-statement credit row.
    if (paymentJournalIds.has(adv.journal_entry_id)) continue;
    // Legacy return credits are zeroed on cancellation, unlike cash receipts.
    const creditPaise = adv.reference?.startsWith('sales_return:')
      ? adv.remaining_paise
      : adv.amount_paise;
    if (creditPaise <= 0) continue;
    out.push({
      date: adv.advance_date,
      transaction: `Advance ${adv.advance_number}`,
      debit_paise: 0,
      credit_paise: creditPaise,
    });
    // Advance applications don't move the combined AR+advance balance — they
    // convert prepayment (a credit already booked at adv.advance_date) into
    // invoice payment (which already shows as the invoice's own debit netting
    // against this credit). Emitting an "applied" row would double-count.
  }
  for (const n of notes) {
    if (n.direction !== 'OUTWARD') continue;
    const adds = n.note_type === 'DEBIT_NOTE';
    out.push({
      date: n.note_date,
      transaction: `${adds ? 'Debit' : 'Credit'} Note ${n.note_number}`,
      debit_paise: adds ? n.total_paise : 0,
      credit_paise: adds ? 0 : n.total_paise,
    });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

function signedCustomerPaymentAmount(payment: Payment): number {
  return payment.direction === 'out' ? -Math.abs(payment.amount_paise) : Math.abs(payment.amount_paise);
}

export function calculateNetPaid(payments: Payment[]): number {
  return payments
    .filter((p) => !p.deleted_at)
    .reduce((sum, payment) => sum + signedCustomerPaymentAmount(payment), 0);
}

export default function CustomerDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { businessId, deviceId, loading } = useActiveBusiness();

  const [customer, setCustomer] = useState<Customer | null>(null);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [advances, setAdvances] = useState<Advance[]>([]);
  const [salesReturns, setSalesReturns] = useState<SalesReturn[]>([]);
  const [notes, setNotes] = useState<GstNote[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [dataLoading, setDataLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [reminderOpen, setReminderOpen] = useState(false);
  const [businessName, setBusinessName] = useState('');
  const [activeTab, setActiveTab] = useState<Tab>('invoices');
  const [invoiceSort, setInvoiceSort] = useState<{
    key: InvoiceSortKey;
    direction: 'asc' | 'desc';
  }>({ key: 'invoice_date', direction: 'desc' });

  // Payment modal state
  const [payOpen, setPayOpen] = useState(false);
  const [payPreselectInvoiceId, setPayPreselectInvoiceId] = useState<string | null>(null);
  const [payAmountStr, setPayAmountStr] = useState('');
  const [payDate, setPayDate] = useState<string>(todayYmd());
  const [payMethod, setPayMethod] = useState<PaymentMethod>('cash');
  const [payAccountId, setPayAccountId] = useState('');
  const [payReference, setPayReference] = useState('');
  const [payNotes, setPayNotes] = useState('');
  const [payAllocMode, setPayAllocMode] = useState<'auto' | 'manual'>('auto');
  const [payAllocations, setPayAllocations] = useState<Record<string, string>>({});
  const [payError, setPayError] = useState<string | null>(null);
  const [paySaving, setPaySaving] = useState(false);

  useEffect(() => {
    if (!businessId || !id) return;
    let cancelled = false;
    setDataLoading(true);
    setError(null);
    (async () => {
      try {
        const [cust, invs, pays, advs, returns, accs, noteRows] = await Promise.all([
          db.customers.get(id),
          db.invoices
            .where('[business_id+customer_id]')
            .equals([businessId, id])
            .toArray(),
          db.payments
            .where('business_id')
            .equals(businessId)
            .filter((p) => p.party_id === id && p.party_type === 'customer')
            .toArray(),
          db.advances
            .where('business_id')
            .equals(businessId)
            .filter((a) => a.party_type === 'customer' && a.party_id === id)
            .toArray(),
          db.sales_returns
            .where('[business_id+customer_id]')
            .equals([businessId, id])
            .toArray(),
          db.accounts.where('business_id').equals(businessId).toArray(),
          db.gst_notes
            .where('business_id')
            .equals(businessId)
            .filter((n) => n.direction === 'OUTWARD' && n.party_id === id)
            .toArray(),
        ]);
        if (cancelled) return;
        setNotes(noteRows);
        setCustomer(cust ?? null);
        setInvoices(
          invs.sort((a, b) => {
            if (a.invoice_date !== b.invoice_date)
              return a.invoice_date < b.invoice_date ? 1 : -1;
            if (a.invoice_number !== b.invoice_number)
              return a.invoice_number < b.invoice_number ? 1 : -1;
            return a.id < b.id ? 1 : -1;
          }),
        );
        setPayments(
          pays.sort((a, b) => {
            if (a.payment_date !== b.payment_date)
              return a.payment_date < b.payment_date ? 1 : -1;
            return a.id < b.id ? 1 : -1;
          }),
        );
        setAdvances(advs);
        setSalesReturns(returns);
        setAccounts(accs);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setDataLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId, id, reloadKey]);

  const asOfYmd = todayYmd();

  // Split originals from credit notes and index by reverses_invoice_id.
  const { originals, creditsByOriginalId } = useMemo(() => {
    const originals = invoices.filter(
      (i) =>
        !i.reverses_invoice_id &&
        i.status !== 'draft' &&
        !i.deleted_at &&
        !i.reversed_by_invoice_id,
    );
    const creditsByOriginalId = new Map<string, Invoice[]>();
    for (const cn of invoices) {
      if (!cn.reverses_invoice_id) continue;
      const arr = creditsByOriginalId.get(cn.reverses_invoice_id) ?? [];
      arr.push(cn);
      creditsByOriginalId.set(cn.reverses_invoice_id, arr);
    }
    return { originals, creditsByOriginalId };
  }, [invoices]);

  const invoiceRows: InvoiceRow[] = useMemo(() => {
    return originals.map((inv) =>
      deriveInvoice(
        inv,
        payments,
        creditsByOriginalId.get(inv.id) ?? [],
        advances,
        asOfYmd,
      ),
    );
  }, [originals, payments, advances, creditsByOriginalId, asOfYmd]);

  const sortedInvoiceRows = useMemo(() => {
    return [...invoiceRows].sort((a, b) => {
      const value = (row: InvoiceRow): string | number => {
        switch (invoiceSort.key) {
          case 'invoice_number': return row.inv.invoice_number;
          case 'invoice_date': return row.inv.invoice_date;
          case 'due_date': return row.inv.due_date ?? '';
          case 'total_paise': return row.inv.total_paise;
          case 'paid_paise': return row.paid_paise;
          case 'outstanding_paise': return row.outstanding_paise;
          case 'dyn_status': return row.dyn_status;
        }
      };
      const av = value(a);
      const bv = value(b);
      const result = typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : String(av ?? '').localeCompare(String(bv ?? ''), undefined, {
            numeric: true,
            sensitivity: 'base',
          });
      return invoiceSort.direction === 'asc' ? result : -result;
    });
  }, [invoiceRows, invoiceSort]);

  function sortInvoices(key: InvoiceSortKey) {
    setInvoiceSort((current) => ({
      key,
      direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc',
    }));
  }

  function invoiceSortHeader(label: string, key: InvoiceSortKey, className = '') {
    const active = invoiceSort.key === key;
    return (
      <button
        type="button"
        className={`customer-table-sort-button ${className}`}
        aria-label={`Sort by ${label}${active ? `, currently ${invoiceSort.direction === 'asc' ? 'ascending' : 'descending'}` : ''}`}
        onClick={() => sortInvoices(key)}
      >
        <span>{label}</span>
        <span aria-hidden="true" className="customer-table-sort-icon">{active ? (invoiceSort.direction === 'asc' ? '↑' : '↓') : '⇅'}</span>
      </button>
    );
  }

  const openInvoiceRows = useMemo(
    () =>
      invoiceRows
        .filter((r) => r.outstanding_paise > 0 && r.dyn_status !== 'CANCELLED')
        .sort((a, b) => {
          if (a.inv.invoice_date !== b.inv.invoice_date) {
            return a.inv.invoice_date < b.inv.invoice_date ? -1 : 1;
          }
          if (a.inv.invoice_number !== b.inv.invoice_number) {
            return a.inv.invoice_number < b.inv.invoice_number ? -1 : 1;
          }
          return a.inv.id < b.inv.id ? -1 : 1;
        }),
    [invoiceRows],
  );

  useEffect(() => {
    if (!businessId) return;
    let cancelled = false;
    void db.businesses.get(businessId).then((b) => {
      if (!cancelled) setBusinessName(b?.name ?? '');
    });
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Financial summary cards.
  const summary = useMemo(() => {
    const nonCancelledOriginals = invoiceRows.filter(
      (r) => r.dyn_status !== 'CANCELLED',
    );
    const totalInvoiced = nonCancelledOriginals.reduce(
      (s, r) => s + r.inv.total_paise,
      0,
    );
    // Total cash received includes on-account payments. Invoice paid totals
    // remain allocation-only and are shown in the invoice table.
    const totalPaid = calculateNetPaid(payments);
    const unallocatedPaid = payments
      .filter((p) => !p.deleted_at)
      .reduce(
        (s, p) =>
          s +
          Math.max(
            0,
            p.amount_paise -
              p.allocations
                .filter((allocation) => allocation.invoice_id)
                .reduce((allocated, allocation) => allocated + allocation.amount_paise, 0),
          ),
        0,
      );
    const invoiceDue = nonCancelledOriginals.reduce(
      (s, r) => s + r.outstanding_paise,
      0,
    );
    const openingBalance = customer?.opening_balance_paise ?? 0;
    const noteNet = notes.reduce(
      (s, n) => s + (n.note_type === 'DEBIT_NOTE' ? 1 : -1) * n.total_paise,
      0,
    );
    const totalDue = Math.max(
      0,
      invoiceDue + Math.max(0, openingBalance) - unallocatedPaid + noteNet,
    );
    const creditLimit = customer?.credit_limit_paise ?? 0;
    const availableCredit =
      creditLimit > 0 ? Math.max(0, creditLimit - totalDue) : null;
    return { totalInvoiced, totalPaid, totalDue, creditLimit, availableCredit };
  }, [invoiceRows, customer, payments, notes]);

  const statementRows = useMemo(() => {
    const rows = buildStatement(invoices, salesReturns, payments, advances, notes);
    let bal = customer?.opening_balance_paise ?? 0;
    return rows.map((r) => {
      bal += r.debit_paise - r.credit_paise;
      return { ...r, balance_paise: bal };
    });
  }, [invoices, salesReturns, payments, advances, notes, customer]);

  const svc = useMemo(() => new PaymentService(), []);

  // Payment modal management ----------------------------------------------

  function openPaymentModal(preselectInvoiceId?: string) {
    setPayError(null);
    setPayPreselectInvoiceId(preselectInvoiceId ?? null);
    setPayDate(todayYmd());
    setPayMethod('cash');
    const cash = accounts.find((a) => a.code === SYSTEM_ACCOUNT_CODES.CASH);
    setPayAccountId(cash?.id ?? '');
    setPayReference('');
    setPayNotes('');
    setPayAllocMode('manual');

    if (preselectInvoiceId) {
      const row = invoiceRows.find((r) => r.inv.id === preselectInvoiceId);
      const outs = row?.outstanding_paise ?? 0;
      setPayAmountStr((outs / 100).toFixed(2));
      setPayAllocations({ [preselectInvoiceId]: (outs / 100).toFixed(2) });
    } else {
      setPayAmountStr('');
      setPayAllocations({});
    }
    setPayOpen(true);
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, tab: Tab) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const tabs: Tab[] = ['invoices', 'payments', 'statement'];
    const current = tabs.indexOf(tab);
    const next = event.key === 'ArrowRight'
      ? tabs[(current + 1) % tabs.length]
      : tabs[(current - 1 + tabs.length) % tabs.length];
    setActiveTab(next);
    window.setTimeout(() => document.getElementById(`customer-tab-${next}`)?.focus(), 0);
  }

  // On method change, auto-pick cash vs bank account.
  useEffect(() => {
    if (!payOpen) return;
    const cash = accounts.find((a) => a.code === SYSTEM_ACCOUNT_CODES.CASH);
    const bank = accounts.find((a) => a.code === SYSTEM_ACCOUNT_CODES.BANK);
    if (payMethod === 'cash') {
      setPayAccountId(cash?.id ?? payAccountId);
    } else {
      setPayAccountId(bank?.id ?? cash?.id ?? payAccountId);
    }
    // Only fire when method changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payMethod]);

  // Live oldest-first auto-allocation preview when in auto mode.
  const autoAllocations = useMemo(() => {
    if (!payPreselectInvoiceId) return {};
    const amountPaise = Math.round(Number(payAmountStr || '0') * 100);
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) return {};
    let remain = amountPaise;
    const out: Record<string, number> = {};
    for (const r of openInvoiceRows) {
      if (remain <= 0) break;
      const take = Math.min(r.outstanding_paise, remain);
      if (take > 0) {
        out[r.inv.id] = take;
        remain -= take;
      }
    }
    return out;
  }, [payAmountStr, openInvoiceRows, payPreselectInvoiceId]);

  // Resolve which allocations will actually be sent to the service.
  const effectiveAllocations = useMemo(() => {
    if (payAllocMode === 'auto') return autoAllocations;
    const out: Record<string, number> = {};
    for (const [invId, str] of Object.entries(payAllocations)) {
      const paise = Math.round(Number(str) * 100);
      if (Number.isFinite(paise) && paise > 0) out[invId] = paise;
    }
    return out;
  }, [payAllocMode, autoAllocations, payAllocations]);

  const effectiveAllocTotal = useMemo(
    () => Object.values(effectiveAllocations).reduce((s, n) => s + n, 0),
    [effectiveAllocations],
  );

  const paymentAmountPaise = useMemo(
    () => Math.round(Number(payAmountStr || '0') * 100),
    [payAmountStr],
  );

  const unallocatedPaise = paymentAmountPaise - effectiveAllocTotal;

  async function savePayment() {
    if (!businessId || !deviceId || !customer) return;
    setPayError(null);

    if (!Number.isFinite(paymentAmountPaise) || paymentAmountPaise <= 0)
      return setPayError('Payment amount must be positive.');
    if (!payAccountId) return setPayError('Pick a cash/bank account.');

    if (effectiveAllocTotal > paymentAmountPaise) {
      return setPayError(
        `Allocations total ${(effectiveAllocTotal / 100).toFixed(2)} exceeds payment amount ${(paymentAmountPaise / 100).toFixed(2)}.`,
      );
    }
    const unallocated = paymentAmountPaise - effectiveAllocTotal;
    for (const [invId, paise] of Object.entries(effectiveAllocations)) {
      const row = invoiceRows.find((r) => r.inv.id === invId);
      if (!row) return setPayError(`Unknown invoice ${invId}.`);
      if (paise > row.outstanding_paise) {
        return setPayError(
          `Allocation to ${row.inv.invoice_number} exceeds outstanding ${(row.outstanding_paise / 100).toFixed(2)}.`,
        );
      }
    }

    const arAccount = accounts.find(
      (a) => a.code === SYSTEM_ACCOUNT_CODES.RECEIVABLE,
    );
    if (!arAccount) return setPayError('Receivable account (1200) is missing in chart of accounts.');

    const paymentNumber = `PAY-${ulid().slice(-10)}`;

    setPaySaving(true);
    try {
      await svc.createPayment({
        business_id: businessId,
        device_id: deviceId,
        payment_number: paymentNumber,
        payment_date: payDate,
        direction: 'in',
        party_type: 'customer',
        party_id: customer.id,
        method: payMethod,
        cash_or_bank_account_id: payAccountId,
        ar_or_ap_account_id: arAccount.id,
        amount_paise: paymentAmountPaise,
        reference: payReference.trim() || undefined,
        notes: payNotes.trim() || undefined,
        allocations: [
          ...Object.entries(effectiveAllocations).map(([invoice_id, amount_paise]) => ({
            invoice_id,
            amount_paise,
          })),
          ...(unallocated > 0 ? [{ as_advance: true, amount_paise: unallocated }] : []),
        ],
        advance_number: unallocated > 0 ? `ADV-${ulid().slice(-10)}` : undefined,
      });
      setPayOpen(false);
      setReloadKey((k) => k + 1);
    } catch (e) {
      setPayError(e instanceof Error ? e.message : String(e));
    } finally {
      setPaySaving(false);
    }
  }

  const invoiceById = useMemo(() => {
    const m = new Map<string, Invoice>();
    for (const inv of invoices) m.set(inv.id, inv);
    return m;
  }, [invoices]);

  const exportStatementCsv = useCallback(async () => {
    if (!customer) return;
    const fname = `customer-statement-${(customer.name || 'unknown')
      .replace(/[^a-zA-Z0-9-]+/g, '_')
      .slice(0, 40)}-${todayYmd()}.csv`;
    const rows = statementRows;
    await streamCsvExport({
      filename: fname,
      columns: [
        { header: 'Date', get: (r: (typeof rows)[number]) => r.date },
        { header: 'Transaction', get: (r: (typeof rows)[number]) => r.transaction },
        {
          header: 'Debit ₹',
          get: (r: (typeof rows)[number]) =>
            r.debit_paise ? (r.debit_paise / 100).toFixed(2) : '',
        },
        {
          header: 'Credit ₹',
          get: (r: (typeof rows)[number]) =>
            r.credit_paise ? (r.credit_paise / 100).toFixed(2) : '',
        },
        {
          header: 'Balance ₹',
          get: (r: (typeof rows)[number]) => (r.balance_paise / 100).toFixed(2),
        },
      ],
      rows,
    });
  }, [statementRows, customer]);

  if (loading || dataLoading) return <div className="p-6 text-slate-500">Loading...</div>;
  if (!businessId)
    return (
      <div className="p-6 text-slate-600">No active business — complete onboarding first.</div>
    );
  if (!customer) return <div className="p-6 text-slate-600">Customer not found.</div>;
  if (error) return <div className="p-6 text-rose-600 whitespace-pre-wrap">{error}</div>;

  return (
    <div className="customer-detail-page">
      <div className="customer-detail-container">
        <div className="customer-detail-back">
          <Link to="/customers" className="text-sm text-indigo-700 hover:underline">
          ← Customers
          </Link>
        </div>

      {/* Section 1: Header */}
      <section className="customer-detail-header">
        <div className="customer-detail-header-content">
          <div>
            <h1 className="customer-detail-title">{customer.name}</h1>
            <div className="customer-detail-meta">
              {customer.phone && <span>📞 {customer.phone}</span>}
              {customer.gstin && <span>GSTIN: {customer.gstin}</span>}
              {customer.state && <span>State: {customer.state}</span>}
            </div>
            {customer.billing_address && (
              <div className="customer-detail-address">{customer.billing_address}</div>
            )}
            <div className="customer-detail-meta customer-detail-meta-secondary">
              <span>
                Credit limit: <Money paise={customer.credit_limit_paise} />
              </span>
              <span>
                Opening balance: <Money paise={customer.opening_balance_paise} />
              </span>
            </div>
          </div>
          <div className="customer-detail-actions">
              <button
                type="button"
                onClick={() => navigate(`/invoices/new?customer=${customer.id}`)}
                className="customer-button customer-button-primary"
              >
                <svg aria-hidden="true" className="customer-action-svg" viewBox="0 0 20 20" fill="none">
                  <path d="M10 4v12M4 10h12" />
                </svg>
                <span>New Invoice</span>
              </button>
              <button
                type="button"
                onClick={() => openPaymentModal()}
                className="customer-button customer-button-secondary"
              >
                <svg aria-hidden="true" className="customer-action-svg" viewBox="0 0 20 20" fill="none">
                  <path d="M10 4v12M4 10h12" />
                </svg>
                <span>Add Payment</span>
              </button>
              <button
                type="button"
                onClick={() => navigate(`/customers?edit=${customer.id}`)}
                className="customer-button customer-button-tertiary"
              >
                <svg aria-hidden="true" className="customer-action-svg customer-edit-svg" viewBox="0 0 20 20" fill="none">
                  <path d="m13.8 3.2 3 3-8.9 8.9-3.7.7.7-3.7 8.9-8.9Z" />
                  <path d="m12.2 4.8 3 3" />
                </svg>
                Edit Customer
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setReminderOpen((o) => !o)}
                  aria-haspopup="menu"
                  aria-expanded={reminderOpen}
                  disabled={summary.totalDue <= 0 || !toReminderPhone(customer.phone)}
                  title={
                    !toReminderPhone(customer.phone)
                      ? 'Add a valid mobile number to send reminders'
                      : summary.totalDue <= 0
                        ? 'Nothing is due'
                        : 'Send a payment reminder'
                  }
                  className="customer-button customer-button-tertiary disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Send Reminder
                </button>
                {reminderOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 z-20 mt-1 w-44 rounded-md border border-slate-200 bg-white py-1 shadow-lg"
                  >
                    {(['whatsapp', 'sms'] as const).map((channel) => (
                      <button
                        key={channel}
                        type="button"
                        role="menuitem"
                        className="block w-full px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50"
                        onClick={() => {
                          setReminderOpen(false);
                          const message = buildPaymentReminderMessage({
                            customerName: customer.name,
                            businessName,
                            totalDuePaise: summary.totalDue,
                            today: todayYmd(),
                            invoices: invoiceRows
                              .filter((r) => r.dyn_status !== 'CANCELLED')
                              .map((r) => ({
                                invoiceNumber: r.inv.invoice_number,
                                dueDate: r.inv.due_date ?? null,
                                outstandingPaise: r.outstanding_paise,
                              })),
                          });
                          const url =
                            channel === 'whatsapp'
                              ? buildReminderWhatsAppUrl(customer.phone, message)
                              : buildReminderSmsUrl(customer.phone, message);
                          if (!url) return;
                          if (channel === 'whatsapp') window.open(url, '_blank', 'noopener,noreferrer');
                          else window.location.href = url;
                        }}
                      >
                        {channel === 'whatsapp' ? 'WhatsApp' : 'SMS'}
                      </button>
                    ))}
                  </div>
                )}
              </div>
          </div>
        </div>
      </section>

      {/* Section 2: Financial Summary */}
      <section className="customer-metrics-grid">
        <SummaryCard label="Total Invoiced" paise={summary.totalInvoiced} />
        <SummaryCard label="Total Paid" paise={summary.totalPaid} />
        <SummaryCard label="Opening Balance" paise={customer.opening_balance_paise} />
        <SummaryCard
          label="Total Due"
          paise={summary.totalDue}
        />
        <SummaryCard
          label="Available Credit"
          paise={summary.availableCredit}
          fallback={summary.availableCredit === null ? 'Not set' : undefined}
        />
      </section>

      {/* Tabs */}
      <div className="customer-tabs" role="tablist" aria-label="Customer details">
        {(['invoices', 'payments', 'statement'] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            id={`customer-tab-${t}`}
            aria-controls={`customer-panel-${t}`}
            aria-selected={activeTab === t}
            tabIndex={activeTab === t ? 0 : -1}
            onClick={() => setActiveTab(t)}
            onKeyDown={(event) => handleTabKeyDown(event, t)}
            className={`customer-tab ${activeTab === t ? 'customer-tab-active' : ''}`}
          >
            <span>{t === 'invoices' ? 'Invoices' : t === 'payments' ? 'Payments' : 'Statement'}</span>
            {t !== 'statement' && (
              <span className="customer-tab-count">
                {t === 'invoices' ? invoiceRows.filter((r) => r.dyn_status !== 'CANCELLED').length : payments.length}
              </span>
            )}
          </button>
        ))}
      </div>

      {activeTab === 'invoices' && (
        <section id="customer-panel-invoices" role="tabpanel" aria-labelledby="customer-tab-invoices" className="customer-table-shell">
          <div className="customer-table-scroll">
            <table className="customer-table data-table min-w-[820px]">
            <thead>
              <tr>
                <th scope="col" aria-sort={invoiceSort.key === 'invoice_number' ? (invoiceSort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>{invoiceSortHeader('Invoice #', 'invoice_number')}</th>
                <th scope="col">Created Date</th>
                <th scope="col">Last Modified Date</th>
                <th scope="col" aria-sort={invoiceSort.key === 'due_date' ? (invoiceSort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>{invoiceSortHeader('Due date', 'due_date')}</th>
                <th scope="col" className="text-right" aria-sort={invoiceSort.key === 'total_paise' ? (invoiceSort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>{invoiceSortHeader('Amount', 'total_paise', 'customer-table-sort-button-right')}</th>
                <th scope="col" className="text-right" aria-sort={invoiceSort.key === 'paid_paise' ? (invoiceSort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>{invoiceSortHeader('Paid', 'paid_paise', 'customer-table-sort-button-right')}</th>
                <th scope="col" className="text-right" aria-sort={invoiceSort.key === 'outstanding_paise' ? (invoiceSort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>{invoiceSortHeader('Due', 'outstanding_paise', 'customer-table-sort-button-right')}</th>
                <th scope="col" aria-sort={invoiceSort.key === 'dyn_status' ? (invoiceSort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>{invoiceSortHeader('Status', 'dyn_status')}</th>
                <th scope="col" className="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {invoiceRows.length === 0 && (
                <tr>
                  <td className="px-2 py-4 text-slate-500 text-center" colSpan={9}>
                    No invoices for this customer yet.
                  </td>
                </tr>
              )}
              {sortedInvoiceRows.map((r) => (
                <tr key={r.inv.id} className="border-t border-slate-100">
                  <td>
                    <Link
                      to={`/invoices/${r.inv.id}`}
                      className="text-indigo-700 hover:underline font-mono text-xs"
                    >
                      {r.inv.invoice_number}
                    </Link>
                  </td>
                  <td><DateTimeCell iso={r.inv.created_at} /></td>
                  <td><DateTimeCell iso={r.inv.updated_at} /></td>
                  <td>
                    {r.inv.due_date ? fmtDateShort(r.inv.due_date) : '—'}
                  </td>
                  <td className="text-right customer-money">
                    <Money paise={r.inv.total_paise} />
                  </td>
                  <td className="text-right customer-money">
                    <Money paise={r.paid_paise} />
                  </td>
                  <td className="text-right customer-money">
                    <Money paise={r.outstanding_paise} />
                  </td>
                  <td>
                    <StatusPill status={r.dyn_status} />
                  </td>
                  <td className="text-right whitespace-nowrap">
                    {r.outstanding_paise > 0 && r.dyn_status !== 'CANCELLED' && (
                      <button
                        type="button"
                        onClick={() => openPaymentModal(r.inv.id)}
                        className="customer-row-button customer-row-button-outline"
                      >
                        Record Payment
                      </button>
                    )}
                    <Link
                      to={`/invoices/${r.inv.id}/print`}
                      className="customer-row-button customer-row-button-quiet"
                    >
                      <svg aria-hidden="true" className="customer-print-svg" viewBox="0 0 20 20" fill="none">
                        <path d="M5 7V3h10v4M5 14H3V8h14v6h-2M5 11h10v6H5v-6Z" />
                      </svg>
                      Print
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
            </table>
          </div>
        </section>
      )}

      {activeTab === 'payments' && (
        <section id="customer-panel-payments" role="tabpanel" aria-labelledby="customer-tab-payments" className="customer-table-shell">
          <div className="customer-table-scroll">
          <table className="customer-table data-table min-w-[760px]">
            <thead>
              <tr>
                <th scope="col">Created Date</th>
                <th scope="col">Last Modified Date</th>
                <th scope="col">Receipt #</th>
                <th scope="col" className="text-right">Amount</th>
                <th scope="col">Method</th>
                <th scope="col">Reference</th>
                <th scope="col">Allocated to</th>
                <th scope="col" className="text-right">Unallocated</th>
              </tr>
            </thead>
            <tbody>
              {payments.length === 0 && (
                <tr>
                <td className="py-10 text-center text-fg-subtle" colSpan={8}>
                    No payments recorded for this customer yet.
                  </td>
                </tr>
              )}
              {payments.map((p) => {
                const allocTotal = p.allocations.reduce((s, a) => s + a.amount_paise, 0);
                const unalloc = Math.max(0, p.amount_paise - allocTotal);
                return (
                  <tr key={p.id} className="align-top">
                    <td><DateTimeCell iso={p.created_at} /></td>
                  <td><DateTimeCell iso={p.updated_at} /></td>
                    <td className="font-mono text-xs">{p.payment_number}</td>
                    <td className="text-right customer-money">
                      <Money paise={p.amount_paise} />
                    </td>
                    <td>{p.method}</td>
                    <td>{p.reference || '—'}</td>
                    <td className="text-xs">
                      {p.allocations.length === 0 ? (
                        <span className="text-slate-500">—</span>
                      ) : (
                        <div className="flex flex-col">
                          {p.allocations.map((a, idx) => (
                            <span key={idx}>
                              {a.invoice_id ? (
                                <Link
                                  to={`/invoices/${a.invoice_id}`}
                                  className="text-indigo-700 hover:underline font-mono"
                                >
                                  {invoiceById.get(a.invoice_id)?.invoice_number ??
                                    a.invoice_id.slice(-8)}
                                </Link>
                              ) : (
                                a.bill_id
                              )}{' '}
                              → <Money paise={a.amount_paise} />
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="text-right customer-money">
                      {unalloc > 0 ? (
                        <span className="text-indigo-700">
                          <Money paise={unalloc} />
                        </span>
                      ) : (
                        <Money paise={0} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </section>
      )}

      {activeTab === 'statement' && (
        <section id="customer-panel-statement" role="tabpanel" aria-labelledby="customer-tab-statement" className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <div className="text-xs text-slate-500">
              Chronological running-balance statement (Debit = customer owes you, Credit = money received).
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={exportStatementCsv}
                className="text-xs bg-indigo-600 text-white rounded px-3 py-1.5 hover:bg-indigo-700"
              >
                Download CSV
              </button>
              <Link
                to={`/parties/customer/${customer.id}/ledger`}
                className="text-xs text-indigo-700 hover:underline self-center"
              >
                Full ledger view →
              </Link>
            </div>
          </div>
          <div className="customer-table-shell">
            <div className="customer-table-scroll">
            <table className="customer-table data-table min-w-[680px]">
              <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                <tr>
                  <th className="text-left px-2 py-2 w-28">Date</th>
                  <th className="text-left px-2 py-2">Transaction</th>
                  <th className="text-right px-2 py-2 w-28">Debit</th>
                  <th className="text-right px-2 py-2 w-28">Credit</th>
                  <th className="text-right px-2 py-2 w-32">Balance</th>
                </tr>
              </thead>
              <tbody>
                {statementRows.length === 0 && (
                  <tr>
                    <td className="px-2 py-4 text-slate-500 text-center" colSpan={5}>
                      No transactions yet.
                    </td>
                  </tr>
                )}
                {statementRows.map((r, idx) => (
                  <tr key={idx} className="border-t border-slate-100">
                    <td className="px-2 py-1.5">{fmtDateShort(r.date)}</td>
                    <td className="px-2 py-1.5">{r.transaction}</td>
                    <td className="px-2 py-1.5 text-right">
                      {r.debit_paise ? <Money paise={r.debit_paise} /> : ''}
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      {r.credit_paise ? <Money paise={r.credit_paise} /> : ''}
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <Money paise={r.balance_paise} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        </section>
      )}

      {payOpen && (
        <PaymentModal
          customerName={customer.name}
          amountStr={payAmountStr}
          setAmountStr={setPayAmountStr}
          date={payDate}
          setDate={setPayDate}
          method={payMethod}
          setMethod={setPayMethod}
          reference={payReference}
          setReference={setPayReference}
          notes={payNotes}
          setNotes={setPayNotes}
          accounts={accounts.filter(
            (a) =>
              a.active === 1 &&
              (a.code === SYSTEM_ACCOUNT_CODES.CASH || a.code === SYSTEM_ACCOUNT_CODES.BANK),
          )}
          accountId={payAccountId}
          setAccountId={setPayAccountId}
          openInvoiceRows={openInvoiceRows}
          allocMode={payAllocMode}
          setAllocMode={setPayAllocMode}
          allocations={payAllocations}
          setAllocations={setPayAllocations}
          autoAllocations={autoAllocations}
          effectiveAllocations={effectiveAllocations}
          effectiveAllocTotal={effectiveAllocTotal}
          unallocatedPaise={unallocatedPaise}
          preselectInvoiceId={payPreselectInvoiceId}
          saving={paySaving}
          error={payError}
          onCancel={() => setPayOpen(false)}
          onSave={savePayment}
        />
      )}
      </div>
    </div>
  );
}

function SummaryCard({
  label,
  paise,
  tone = 'slate',
  fallback,
}: {
  label: string;
  paise: number | null;
  tone?: 'slate' | 'emerald' | 'rose' | 'blue';
  fallback?: string;
}) {
  return (
    <div className="customer-metric-card">
      <div className="customer-metric-label">{label}</div>
      <div className={`customer-metric-value ${tone !== 'slate' ? `customer-metric-value-${tone}` : ''}`}>
        {paise === null ? (
          <span className="text-slate-400 text-base font-normal">{fallback ?? '—'}</span>
        ) : (
          <Money paise={paise} />
        )}
      </div>
    </div>
  );
}

function StatusPill({ status }: { status: InvoiceRow['dyn_status'] }) {
  const cls =
    status === 'PAID'
      ? 'bg-emerald-100 text-emerald-800'
      : status === 'PARTIALLY_PAID'
        ? 'bg-amber-100 text-amber-800'
        : status === 'OVERDUE'
          ? 'bg-rose-100 text-rose-800'
          : status === 'CANCELLED'
            ? 'bg-slate-100 text-slate-500'
            : 'bg-slate-100 text-slate-700';
  const label =
    status === 'PAID'
      ? 'Paid'
      : status === 'PARTIALLY_PAID'
        ? 'Partially Paid'
        : status === 'OVERDUE'
          ? 'Overdue'
          : status === 'CANCELLED'
            ? 'Cancelled'
            : 'Unpaid';
  return (
    <span className={`inline-block text-xs px-2 py-0.5 rounded ${cls}`}>{label}</span>
  );
}

interface PaymentModalProps {
  customerName: string;
  amountStr: string;
  setAmountStr: (s: string) => void;
  date: string;
  setDate: (s: string) => void;
  method: PaymentMethod;
  setMethod: (m: PaymentMethod) => void;
  reference: string;
  setReference: (s: string) => void;
  notes: string;
  setNotes: (s: string) => void;
  accounts: Account[];
  accountId: string;
  setAccountId: (s: string) => void;
  openInvoiceRows: InvoiceRow[];
  allocMode: 'auto' | 'manual';
  setAllocMode: (m: 'auto' | 'manual') => void;
  allocations: Record<string, string>;
  setAllocations: (r: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) => void;
  autoAllocations: Record<string, number>;
  effectiveAllocations: Record<string, number>;
  effectiveAllocTotal: number;
  unallocatedPaise: number;
  preselectInvoiceId: string | null;
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: () => void;
}

function PaymentModal(props: PaymentModalProps) {
  const {
    customerName,
    amountStr,
    setAmountStr,
    date,
    setDate,
    method,
    setMethod,
    reference,
    setReference,
    notes,
    setNotes,
    accounts,
    accountId,
    setAccountId,
    openInvoiceRows,
    allocMode,
    setAllocMode,
    allocations,
    setAllocations,
    autoAllocations,
    effectiveAllocations,
    effectiveAllocTotal,
    unallocatedPaise,
    preselectInvoiceId,
    saving,
    error,
    onCancel,
    onSave,
  } = props;

  return (
    <div className="fixed inset-0 bg-slate-200/60 backdrop-blur-sm z-40 flex items-start justify-center p-6 overflow-y-auto">
      <div className="bg-white rounded shadow-lg w-full max-w-2xl">
        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
          <h2 className="font-semibold">Receive Payment — {customerName}</h2>
          <button
            type="button"
            onClick={onCancel}
            className="text-slate-500 hover:text-slate-900"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <div className="px-4 py-3 flex flex-col gap-3 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col">
              <span className="text-slate-600 mb-1">Amount ₹</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={amountStr}
                onChange={(e) => setAmountStr(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1.5 text-right"
              />
            </label>
            <label className="flex flex-col">
              <span className="text-slate-600 mb-1">Date</span>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1.5"
              />
            </label>
            <label className="flex flex-col">
              <span className="text-slate-600 mb-1">Payment method</span>
              <select
                value={method}
                onChange={(e) => setMethod(e.target.value as PaymentMethod)}
                className="border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                {METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col">
              <span className="text-slate-600 mb-1">Deposit account</span>
              <select
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                <option value="">— pick account —</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} · {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col col-span-2">
              <span className="text-slate-600 mb-1">Reference #</span>
              <input
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1.5"
                placeholder="UPI txn / cheque # / bank ref"
              />
            </label>
            <label className="flex flex-col col-span-2">
              <span className="text-slate-600 mb-1">Notes</span>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1.5 h-16"
              />
            </label>
          </div>

          <div className="border-t border-slate-100 pt-3">
            <div className="flex items-center justify-between mb-2">
              <div className="font-medium">Apply payment to</div>
              <div className="flex gap-1 text-xs">
                <button
                  type="button"
                  onClick={() => setAllocMode('auto')}
                  className={
                    allocMode === 'auto'
                      ? 'bg-indigo-600 text-white rounded px-2 py-1'
                      : 'border border-slate-300 rounded px-2 py-1 hover:bg-slate-50'
                  }
                >
                  Oldest first (auto)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAllocMode('manual');
                    // Seed manual allocations from current auto preview if empty.
                    setAllocations((prev) => {
                      if (Object.keys(prev).length > 0) return prev;
                      const seeded: Record<string, string> = {};
                      for (const [invId, paise] of Object.entries(autoAllocations)) {
                        seeded[invId] = (paise / 100).toFixed(2);
                      }
                      return seeded;
                    });
                  }}
                  className={
                    allocMode === 'manual'
                      ? 'bg-indigo-600 text-white rounded px-2 py-1'
                      : 'border border-slate-300 rounded px-2 py-1 hover:bg-slate-50'
                  }
                >
                  Manual
                </button>
              </div>
            </div>

            {openInvoiceRows.length === 0 ? (
              <div className="text-xs text-slate-500 border border-dashed border-slate-300 rounded p-3">
                No outstanding invoices. The payment will be recorded against the customer's overall balance.
              </div>
            ) : (
              <div className="border border-slate-200 rounded overflow-hidden">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-600">
                    <tr>
                      <th className="text-left px-2 py-1.5">Invoice</th>
                      <th className="text-left px-2 py-1.5">Date</th>
                      <th className="text-right px-2 py-1.5">Outstanding</th>
                      <th className="text-right px-2 py-1.5 w-32">
                        {allocMode === 'auto' ? 'Auto-apply' : 'Apply ₹'}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {openInvoiceRows.map((r) => {
                      const isPreselect = preselectInvoiceId === r.inv.id;
                      const autoPaise = autoAllocations[r.inv.id] ?? 0;
                      const currentManual = allocations[r.inv.id] ?? '';
                      return (
                        <tr
                          key={r.inv.id}
                          className={`border-t border-slate-100 ${
                            isPreselect ? 'bg-emerald-50/50' : ''
                          }`}
                        >
                          <td className="px-2 py-1.5 font-mono">{r.inv.invoice_number}</td>
                          <td className="px-2 py-1.5">{fmtDateShort(r.inv.invoice_date)}</td>
                          <td className="px-2 py-1.5 text-right">
                            <Money paise={r.outstanding_paise} />
                          </td>
                          <td className="px-2 py-1.5 text-right">
                            {allocMode === 'auto' ? (
                              autoPaise > 0 ? (
                                <Money paise={autoPaise} />
                              ) : (
                                <span className="text-slate-400">—</span>
                              )
                            ) : (
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                max={r.outstanding_paise / 100}
                                value={currentManual}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setAllocations((prev) => {
                                    const next = { ...prev };
                                    if (v === '' || Number(v) === 0) delete next[r.inv.id];
                                    else next[r.inv.id] = v;
                                    return next;
                                  });
                                }}
                                placeholder="0.00"
                                className="w-24 border border-slate-300 rounded px-1.5 py-0.5 text-right"
                              />
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div className="mt-2 text-xs text-slate-600 flex justify-between">
              <span>
                Allocated total: <Money paise={effectiveAllocTotal} />
              </span>
              <span>
                Unallocated (held on account):{' '}
                <strong className={unallocatedPaise !== 0 ? 'text-rose-700' : ''}>
                  <Money paise={Math.max(0, unallocatedPaise)} />
                </strong>
              </span>
            </div>
          </div>
        </div>

        {error && (
          <div className="mx-4 mb-3 text-xs text-rose-600 whitespace-pre-wrap border border-rose-200 bg-rose-50 rounded px-2 py-1.5">
            {error}
          </div>
        )}

        <div className="px-4 py-3 border-t border-slate-200 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="text-sm border border-slate-300 rounded px-3 py-1.5 hover:bg-slate-100"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={onSave}
            className="customer-button customer-button-primary disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Payment'}
          </button>
        </div>
      </div>
    </div>
  );
}
