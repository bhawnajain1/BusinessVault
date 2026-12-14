import Dexie from 'dexie';
import { ulid } from 'ulid';
import { db as defaultDb, type BusinessVaultDB } from '../db';
import type {
  Advance,
  Invoice,
  JournalEntry,
  JournalLine,
  Payment,
  PaymentAllocation,
  PaymentDirection,
  PaymentMethod,
  PartyType,
  Purchase,
  SyncEvent,
} from '../db/types';
import { GENESIS_HASH, canonicalJson, sha256Hex } from '../journal/event';
import { SYSTEM_ACCOUNT_CODES, findAccountByCode } from './coa';
import { reconcileAfter } from './reconciliation';
import { log } from '../lib/log';

// UI-facing payment split — three tendered methods plus "credit" (unpaid).
// Credit does NOT produce a Payment row; the invoice balance already reflects it.
export interface InvoicePaymentSplit {
  cash_paise: number;
  card_paise: number;
  upi_paise: number;
  credit_paise: number;
}

export interface PaymentAllocationInput {
  invoice_id?: string;
  bill_id?: string;
  // When true, this slice is held on account as a customer/supplier advance
  // instead of settling an invoice/bill. Materializes one Advance row inside
  // the same transaction as the payment (spec §13/§14: overpayment must not
  // become negative outstanding — the excess is an explicit advance instead).
  // Exactly one of {invoice_id, bill_id, as_advance} is set per allocation.
  as_advance?: boolean;
  amount_paise: number;
}

export interface CreatePaymentInput {
  business_id: string;
  device_id: string;
  payment_number: string;
  payment_date: string;
  direction: PaymentDirection;
  party_type: PartyType;
  party_id: string;
  method: PaymentMethod;
  bank_name?: string;
  cash_or_bank_account_id: string;
  ar_or_ap_account_id: string;
  amount_paise: number;
  reference?: string;
  notes?: string;
  allocations: PaymentAllocationInput[];
  // Required when any allocation has as_advance=true. Numbering the advance
  // stays under caller control so it fits the caller's PAY-/ADV- scheme.
  advance_number?: string;
  idempotency_key?: string;
}

export interface RefundPaymentInput {
  business_id: string;
  device_id: string;
  payment_id: string;
  refund_payment_number: string;
  refund_date: string;
  reason: string;
  idempotency_key?: string;
}

export interface EditPaymentInput {
  business_id: string;
  device_id: string;
  payment_id: string;
  payment_date: string;
  method: PaymentMethod;
  bank_name?: string;
  cash_or_bank_account_id: string;
  ar_or_ap_account_id: string;
  amount_paise: number;
  reference?: string;
  notes?: string;
  // Invoice (payment in) or bill (payment out) slices, plus at most one
  // as_advance slice for money held on account. They must sum to amount_paise.
  // Party and direction cannot be changed by an edit.
  allocations: Array<{ invoice_id?: string; bill_id?: string; as_advance?: boolean; amount_paise: number }>;
  // Required only when the edit adds an on-account slice to a payment that had none.
  advance_number?: string;
}

export class PaymentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentValidationError';
  }
}

export class PaymentService {
  constructor(private readonly db: BusinessVaultDB = defaultDb) {}

  async createPayment(input: CreatePaymentInput): Promise<Payment> {
    validateCreateInput(input);

    const paymentId = ulid();
    const journalEntryId = ulid();
    const now = new Date().toISOString();
    const allocationsPreview = previewAllocations(input);
    const advanceAmount = allocationsPreview
      .filter((a) => a.advance_id === '__PENDING__')
      .reduce((s, a) => s + a.amount_paise, 0);
    const allocatedAmount = input.amount_paise - advanceAmount;

    // Advance-account lookup only when there's excess to capture on account.
    const advanceAcctCode =
      input.party_type === 'customer'
        ? SYSTEM_ACCOUNT_CODES.CUSTOMER_ADVANCE
        : SYSTEM_ACCOUNT_CODES.SUPPLIER_ADVANCE;
    const advanceAcct =
      advanceAmount > 0
        ? await findAccountByCode(input.business_id, advanceAcctCode, {
            db: this.db,
          })
        : null;
    if (advanceAmount > 0 && !advanceAcct) {
      throw new PaymentValidationError(
        `Advance account (code ${advanceAcctCode}) not found — run "Repair chart of accounts" in Settings.`,
      );
    }
    if (advanceAmount > 0 && !input.advance_number?.trim()) {
      throw new PaymentValidationError(
        'advance_number is required when any allocation has as_advance=true',
      );
    }

    // Materialize the Advance row up front so the payment's allocation slice
    // references a real advance_id (the JE and Advance share journal_entry_id).
    const advanceId = advanceAmount > 0 ? ulid() : null;
    const advance: Advance | null = advanceId
      ? {
          id: advanceId,
          business_id: input.business_id,
          advance_number: input.advance_number!.trim(),
          advance_date: input.payment_date,
          party_type: input.party_type,
          party_id: input.party_id,
          method: input.method,
          account_id: input.cash_or_bank_account_id,
          amount_paise: advanceAmount,
          remaining_paise: advanceAmount,
          reference: input.reference ?? '',
          notes: `Auto-created from excess on payment ${input.payment_number}`,
          applications: [],
          journal_entry_id: journalEntryId,
          created_at: now,
          updated_at: now,
          entity_version: 1,
        }
      : null;
    if (advanceId) {
      for (const a of allocationsPreview) {
        if (a.advance_id === '__PENDING__') a.advance_id = advanceId;
      }
    }

    const paymentPreview: Payment = {
      id: paymentId,
      business_id: input.business_id,
      payment_number: input.payment_number,
      payment_date: input.payment_date,
      direction: input.direction,
      party_type: input.party_type,
      party_id: input.party_id,
      method: input.method,
      bank_name: input.bank_name?.trim() || null,
      account_id: input.cash_or_bank_account_id,
      amount_paise: input.amount_paise,
      reference: input.reference ?? '',
      notes: input.notes ?? '',
      allocations: allocationsPreview,
      idempotency_key: input.idempotency_key?.trim() || null,
      journal_entry_id: journalEntryId,
      created_at: now,
      updated_at: now,
      entity_version: 1,
    };

    const createdHash = await sha256Hex(canonicalJson(paymentPreview));
    const advanceHash = advance ? await sha256Hex(canonicalJson(advance)) : '';
    const allocatedHash =
      allocationsPreview.length > 0
        ? await sha256Hex(
            canonicalJson({
              payment_id: paymentId,
              allocations: allocationsPreview,
            }),
          )
        : '';

    return await this.db.transaction(
      'rw',
      [
        this.db.payments,
        this.db.invoices,
        this.db.purchases,
        this.db.advances,
        this.db.journal_entries,
        this.db.journal_lines,
        this.db.sync_events,
      ],
      async () => {
        const existing = await this.db.payments
          .where('[business_id+payment_number]')
          .equals([input.business_id, input.payment_number])
          .first();
        if (existing) {
          if (!samePaymentRequest(existing, paymentPreview)) {
            log.warn('payment', 'payment create rejected: identity conflict', {
              businessId: input.business_id,
              paymentNumber: input.payment_number,
              existingPaymentId: existing.id,
              requestedIdempotencyKey: paymentPreview.idempotency_key,
            });
            throw new PaymentValidationError(
              `payment number "${input.payment_number}" is already used by a different payment`,
            );
          }
          log.info('payment', 'idempotent payment create reused existing row', {
            businessId: input.business_id,
            paymentNumber: input.payment_number,
            paymentId: existing.id,
          });
          return existing;
        }

        await this.applyAllocationsToTargets(
          {
            business_id: input.business_id,
            direction: input.direction,
            party_type: input.party_type,
            party_id: input.party_id,
          },
          allocationsPreview,
          'apply',
        );

        const journal = buildJournalEntry({
          id: journalEntryId,
          business_id: input.business_id,
          entry_date: input.payment_date,
          direction: input.direction,
          amount_paise: input.amount_paise,
          cash_or_bank_account_id: input.cash_or_bank_account_id,
          ar_or_ap_account_id: input.ar_or_ap_account_id,
          allocated_paise: allocatedAmount,
          advance_paise: advanceAmount,
          advance_account_id: advanceAcct?.id ?? null,
          party_type: input.party_type,
          party_id: input.party_id,
          ref_id: paymentId,
          narration: `Payment ${input.payment_number}`,
          reverses_id: null,
          now,
        });

        if (advance) await this.db.advances.add(advance);
        await this.db.payments.add(paymentPreview);
        await this.db.journal_entries.add(journal.entry);
        await this.db.journal_lines.bulkAdd(journal.lines);

        if (advance) {
          await this.writeEventPrehashed({
            business_id: input.business_id,
            device_id: input.device_id,
            entity_type: 'advance',
            entity_id: advance.id,
            operation: 'created',
            entity_version: 1,
            payload: advance,
            payload_hash: advanceHash,
            timestamp: now,
          });
        }

        await this.writeEventPrehashed({
          business_id: input.business_id,
          device_id: input.device_id,
          entity_type: 'payment',
          entity_id: paymentId,
          operation: 'created',
          entity_version: 1,
          payload: paymentPreview,
          payload_hash: createdHash,
          timestamp: now,
        });
        await this.writeEventPrehashed({
          business_id: input.business_id,
          device_id: input.device_id,
          entity_type: 'journal_entry',
          entity_id: journal.entry.id,
          operation: 'posted',
          entity_version: 1,
          payload: journal.entry,
          timestamp: now,
        });
        for (const jl of journal.lines) {
          await this.writeEventPrehashed({
            business_id: input.business_id,
            device_id: input.device_id,
            entity_type: 'journal_line',
            entity_id: jl.id,
            operation: 'created',
            entity_version: 1,
            payload: jl,
            timestamp: now,
          });
        }

        if (allocationsPreview.length > 0) {
          await this.writeEventPrehashed({
            business_id: input.business_id,
            device_id: input.device_id,
            entity_type: 'payment',
            entity_id: paymentId,
            operation: 'allocated',
            entity_version: 2,
            payload: {
              payment_id: paymentId,
              allocations: allocationsPreview,
            },
            payload_hash: allocatedHash,
            timestamp: now,
          });
        }

        log.info('payment', 'payment created', {
          businessId: input.business_id,
          paymentId,
          paymentNumber: input.payment_number,
          amountPaise: input.amount_paise,
          allocationCount: allocationsPreview.length,
          advanceAmountPaise: advanceAmount,
        });

        return paymentPreview;
      },
    );
  }

  async refundPayment(input: RefundPaymentInput): Promise<Payment> {
    const requestKey = input.idempotency_key?.trim() || null;
    if (requestKey) {
      const prior = await this.db.payments
        .where('[business_id+idempotency_key]')
        .equals([input.business_id, requestKey])
        .first();
      if (prior) {
        if (prior.amount_paise >= 0 || !prior.reference.startsWith('refund of ')) {
          log.warn('payment', 'refund rejected: idempotency key belongs to another payment', {
            businessId: input.business_id,
            idempotencyKey: requestKey,
            paymentId: prior.id,
          });
          throw new PaymentValidationError('idempotency key is already used by another payment');
        }
        log.info('payment', 'idempotent refund reused existing row', {
          businessId: input.business_id,
          idempotencyKey: requestKey,
          refundPaymentId: prior.id,
        });
        return prior;
      }
    }
    const original = await this.db.payments.get(input.payment_id);
    if (!original) {
      throw new PaymentValidationError(
        `payment ${input.payment_id} not found`,
      );
    }
    if (original.business_id !== input.business_id) {
      throw new PaymentValidationError('business_id mismatch');
    }
    if (original.amount_paise < 0) {
      throw new PaymentValidationError(
        'cannot refund a refund/reversal payment',
      );
    }
    // Advance-carrying refunds would require unwinding the Advance row too
    // (its remaining_paise may already be partly consumed by apply-to-invoice).
    // Not modeled yet — cancel the associated advance explicitly first.
    if (original.allocations.some((a) => a.advance_id)) {
      throw new PaymentValidationError(
        'cannot refund a payment with on-account (as_advance) slices — cancel the associated advance first',
      );
    }
    const originalEntry = await this.db.journal_entries.get(
      original.journal_entry_id,
    );
    if (!originalEntry) {
      throw new PaymentValidationError(
        `journal_entry ${original.journal_entry_id} not found`,
      );
    }
    if (originalEntry.reversed_by_id) {
      log.warn('payment', 'refund rejected: payment already reversed', {
        businessId: input.business_id,
        paymentId: original.id,
        reversalJournalId: originalEntry.reversed_by_id,
      });
      throw new PaymentValidationError('payment has already been refunded');
    }
    const originalLines = await this.db.journal_lines
      .where('[business_id+entry_id]')
      .equals([input.business_id, original.journal_entry_id])
      .toArray();

    const refundId = ulid();
    const refundJournalId = ulid();
    const now = new Date().toISOString();
    const reversedDirection: PaymentDirection =
      original.direction === 'in' ? 'out' : 'in';

    const refundAllocations: PaymentAllocation[] = original.allocations.map(
      (a) => ({
        invoice_id: a.invoice_id,
        bill_id: a.bill_id,
        advance_id: a.advance_id,
        amount_paise: -a.amount_paise,
      }),
    );

    const refund: Payment = {
      id: refundId,
      business_id: input.business_id,
      payment_number: input.refund_payment_number,
      payment_date: input.refund_date,
      direction: reversedDirection,
      party_type: original.party_type,
      party_id: original.party_id,
      method: original.method,
      account_id: original.account_id,
      amount_paise: -original.amount_paise,
      reference: `refund of ${original.payment_number}`,
      notes: input.reason,
      allocations: refundAllocations,
      idempotency_key: requestKey,
      journal_entry_id: refundJournalId,
      created_at: now,
      updated_at: now,
      entity_version: 1,
    };

    const reversalEntry: JournalEntry = {
      id: refundJournalId,
      business_id: input.business_id,
      entry_number: `${originalEntry.entry_number}-REV`,
      entry_date: input.refund_date,
      narration: `Refund of ${original.payment_number}: ${input.reason}`,
      ref_type: 'reversal',
      ref_id: refundId,
      reversed_by_id: null,
      reverses_id: original.journal_entry_id,
      total_debit_paise: originalEntry.total_credit_paise,
      total_credit_paise: originalEntry.total_debit_paise,
      posted: 1,
      created_at: now,
      updated_at: now,
      entity_version: 1,
    };

    const sortedOriginalLines = [...originalLines].sort(
      (a, b) => a.line_no - b.line_no,
    );
    const reversalLines: JournalLine[] = sortedOriginalLines.map((l, idx) => ({
      id: ulid(),
      business_id: input.business_id,
      entry_id: refundJournalId,
      line_no: idx + 1,
      account_id: l.account_id,
      debit_paise: l.credit_paise,
      credit_paise: l.debit_paise,
      party_type: l.party_type,
      party_id: l.party_id,
      description: `Reverse: ${l.description}`,
    }));

    const refundCreatedHash = await sha256Hex(canonicalJson(refund));
    const reversedPayload = {
      payment_id: original.id,
      reversed_by_payment_id: refundId,
      reason: input.reason,
      reversed_at: now,
    };
    const reversedHash = await sha256Hex(canonicalJson(reversedPayload));

    const refunded = await this.db.transaction(
      'rw',
      [
        this.db.payments,
        this.db.invoices,
        this.db.purchases,
        this.db.journal_entries,
        this.db.journal_lines,
        this.db.sync_events,
      ],
      async () => {
        await this.applyAllocationsToTargets(
          {
            business_id: input.business_id,
            direction: original.direction,
            party_type: original.party_type,
            party_id: original.party_id,
          },
          original.allocations,
          'reverse',
        );

        await this.db.payments.add(refund);
        await this.db.journal_entries.add(reversalEntry);
        await this.db.journal_lines.bulkAdd(reversalLines);

        await this.db.journal_entries.update(original.journal_entry_id, {
          reversed_by_id: reversalEntry.id,
          updated_at: now,
        });

        await this.writeEventPrehashed({
          business_id: input.business_id,
          device_id: input.device_id,
          entity_type: 'payment',
          entity_id: refundId,
          operation: 'created',
          entity_version: 1,
          payload: refund,
          payload_hash: refundCreatedHash,
          timestamp: now,
        });
        await this.writeEventPrehashed({
          business_id: input.business_id,
          device_id: input.device_id,
          entity_type: 'journal_entry',
          entity_id: reversalEntry.id,
          operation: 'posted',
          entity_version: 1,
          payload: reversalEntry,
          timestamp: now,
        });
        for (const jl of reversalLines) {
          await this.writeEventPrehashed({
            business_id: input.business_id,
            device_id: input.device_id,
            entity_type: 'journal_line',
            entity_id: jl.id,
            operation: 'created',
            entity_version: 1,
            payload: jl,
            timestamp: now,
          });
        }

        await this.writeEventPrehashed({
          business_id: input.business_id,
          device_id: input.device_id,
          entity_type: 'payment',
          entity_id: original.id,
          operation: 'reversed',
          entity_version: (original.entity_version ?? 1) + 1,
          payload: reversedPayload,
          payload_hash: reversedHash,
          timestamp: now,
        });

        return refund;
      },
    );
    // §17: verify reversing JE balances the original and invoice
    // paid_paise / advance remaining figures agree post-refund.
    await reconcileAfter(input.business_id, 'payment.refund', {
      db: this.db,
    });
    log.info('payment', 'payment refunded', {
      businessId: input.business_id,
      paymentId: original.id,
      refundPaymentId: refunded.id,
      amountPaise: original.amount_paise,
    });
    return refunded;
  }

  /**
   * Edits a payment in place (same id and payment number). The previous journal
   * entry is reversed and a new one posted, the old allocations are un-applied
   * and the new ones applied, all in one transaction, so the books always
   * balance and the audit trail keeps both versions.
   *
   * An on-account (advance) slice is edited together with the payment, but only
   * while that advance is still unused. Not editable: refund/reversal rows,
   * deleted or already-reversed payments, and payments whose advance has already
   * been applied to an invoice/bill.
   */
  async editPayment(input: EditPaymentInput): Promise<Payment> {
    const original = await this.db.payments.get(input.payment_id);
    if (!original) throw new PaymentValidationError(`payment ${input.payment_id} not found`);
    if (original.business_id !== input.business_id) {
      throw new PaymentValidationError('business_id mismatch');
    }
    if (original.deleted_at) throw new PaymentValidationError('a deleted payment cannot be edited');
    if (original.amount_paise <= 0 || original.reference.startsWith('refund of ')) {
      throw new PaymentValidationError('a refund/reversal payment cannot be edited');
    }
    if (original.allocations.length === 0) {
      throw new PaymentValidationError('payment has no allocations and cannot be edited');
    }
    const originalAdvanceSlices = original.allocations.filter((a) => a.advance_id);
    if (originalAdvanceSlices.length > 1) {
      throw new PaymentValidationError('payments with several on-account slices cannot be edited');
    }
    const originalAdvance = originalAdvanceSlices[0]?.advance_id
      ? await this.db.advances.get(originalAdvanceSlices[0].advance_id)
      : undefined;
    if (originalAdvanceSlices.length === 1) {
      if (!originalAdvance || originalAdvance.deleted_at) {
        throw new PaymentValidationError('the on-account amount of this payment no longer exists');
      }
      if (originalAdvance.applications.length > 0 || originalAdvance.remaining_paise !== originalAdvance.amount_paise) {
        throw new PaymentValidationError(
          'the on-account amount of this payment has already been applied to an invoice/bill, so it cannot be edited',
        );
      }
    }
    if (!Number.isInteger(input.amount_paise) || input.amount_paise <= 0) {
      throw new PaymentValidationError('amount_paise must be positive integer');
    }
    if (!input.cash_or_bank_account_id || !input.ar_or_ap_account_id) {
      throw new PaymentValidationError('cash_or_bank_account_id and ar_or_ap_account_id required');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.payment_date)) {
      throw new PaymentValidationError('payment_date must be YYYY-MM-DD');
    }
    // Reuses the create-time checks: positive slices, correct target type for the
    // direction, and SUM(allocations) === amount_paise (no advance slices here).
    if (input.allocations.length === 0) throw new PaymentValidationError('at least one allocation required');
    const newAllocations = previewAllocations({
      ...input,
      payment_number: original.payment_number,
      direction: original.direction,
      party_type: original.party_type,
      party_id: original.party_id,
      allocations: input.allocations.map((a) => ({
        invoice_id: a.invoice_id,
        bill_id: a.bill_id,
        as_advance: a.as_advance,
        amount_paise: a.amount_paise,
      })),
    });
    const targetIds = newAllocations.filter((a) => a.advance_id === undefined).map((a) => a.invoice_id ?? a.bill_id);
    if (new Set(targetIds).size !== targetIds.length) {
      throw new PaymentValidationError('each invoice/bill may appear only once');
    }
    const newAdvanceAmount = newAllocations
      .filter((a) => a.advance_id === '__PENDING__')
      .reduce((sum, a) => sum + a.amount_paise, 0);
    if (input.allocations.filter((a) => a.as_advance).length > 1) {
      throw new PaymentValidationError('only one on-account slice is allowed');
    }
    const advanceAcctCode =
      original.party_type === 'customer' ? SYSTEM_ACCOUNT_CODES.CUSTOMER_ADVANCE : SYSTEM_ACCOUNT_CODES.SUPPLIER_ADVANCE;
    const advanceAcct = newAdvanceAmount > 0
      ? await findAccountByCode(original.business_id, advanceAcctCode, { db: this.db })
      : null;
    if (newAdvanceAmount > 0 && !advanceAcct) {
      throw new PaymentValidationError(
        `Advance account (code ${advanceAcctCode}) not found — run "Repair chart of accounts" in Settings.`,
      );
    }
    if (newAdvanceAmount > 0 && !originalAdvance && !input.advance_number?.trim()) {
      throw new PaymentValidationError('advance_number is required when adding an on-account slice');
    }
    const advanceId = newAdvanceAmount > 0 ? originalAdvance?.id ?? ulid() : null;
    for (const a of newAllocations) if (a.advance_id === '__PENDING__') a.advance_id = advanceId ?? undefined;

    const originalEntry = await this.db.journal_entries.get(original.journal_entry_id);
    if (!originalEntry) {
      throw new PaymentValidationError(`journal_entry ${original.journal_entry_id} not found`);
    }
    if (originalEntry.reversed_by_id) {
      throw new PaymentValidationError('payment has already been reversed');
    }

    const now = new Date().toISOString();
    const reversalJournalId = ulid();
    const newJournalId = ulid();
    const bankName = input.method === 'bank' ? input.bank_name?.trim() || null : null;
    const updated: Payment = {
      ...original,
      payment_date: input.payment_date,
      method: input.method,
      bank_name: bankName,
      account_id: input.cash_or_bank_account_id,
      amount_paise: input.amount_paise,
      reference: input.reference ?? '',
      notes: input.notes ?? '',
      allocations: newAllocations,
      journal_entry_id: newJournalId,
      updated_at: now,
      entity_version: (original.entity_version ?? 1) + 1,
    };
    // Keep the on-account row in step with the payment (same JE, account, date, amount).
    let advanceAfter: Advance | null = null;
    let advanceOp: 'created' | 'updated' | null = null;
    if (advanceId && originalAdvance) {
      advanceAfter = {
        ...originalAdvance,
        advance_date: input.payment_date,
        method: input.method,
        account_id: input.cash_or_bank_account_id,
        amount_paise: newAdvanceAmount,
        remaining_paise: newAdvanceAmount,
        reference: input.reference ?? '',
        journal_entry_id: newJournalId,
        updated_at: now,
        entity_version: originalAdvance.entity_version + 1,
      };
      advanceOp = 'updated';
    } else if (advanceId) {
      advanceAfter = {
        id: advanceId,
        business_id: original.business_id,
        advance_number: input.advance_number!.trim(),
        advance_date: input.payment_date,
        party_type: original.party_type,
        party_id: original.party_id,
        method: input.method,
        account_id: input.cash_or_bank_account_id,
        amount_paise: newAdvanceAmount,
        remaining_paise: newAdvanceAmount,
        reference: input.reference ?? '',
        notes: `Auto-created from excess on payment ${original.payment_number}`,
        applications: [],
        journal_entry_id: newJournalId,
        created_at: now,
        updated_at: now,
        entity_version: 1,
      };
      advanceOp = 'created';
    } else if (originalAdvance) {
      // The edit no longer holds anything on account: retire the advance.
      advanceAfter = {
        ...originalAdvance,
        deleted_at: now,
        deleted_reason: `payment ${original.payment_number} edited`,
        updated_at: now,
        entity_version: originalAdvance.entity_version + 1,
      };
      advanceOp = 'updated';
    }
    const updatedHash = await sha256Hex(canonicalJson(updated));

    const result = await this.db.transaction(
      'rw',
      [
        this.db.payments,
        this.db.invoices,
        this.db.purchases,
        this.db.advances,
        this.db.journal_entries,
        this.db.journal_lines,
        this.db.sync_events,
      ],
      async () => {
        // Re-read inside the transaction so a concurrent edit cannot be overwritten.
        const current = await this.db.payments.get(original.id);
        if (!current || current.entity_version !== original.entity_version) {
          throw new PaymentValidationError('payment was changed elsewhere — reload and try again');
        }
        if (originalAdvance) {
          const liveAdvance = await this.db.advances.get(originalAdvance.id);
          if (!liveAdvance || liveAdvance.entity_version !== originalAdvance.entity_version) {
            throw new PaymentValidationError('the on-account amount was changed elsewhere — reload and try again');
          }
        }
        const ctx = {
          business_id: original.business_id,
          direction: original.direction,
          party_type: original.party_type,
          party_id: original.party_id,
        };
        await this.applyAllocationsToTargets(ctx, original.allocations, 'reverse');
        await this.applyAllocationsToTargets(ctx, newAllocations, 'apply');

        const originalLines = (
          await this.db.journal_lines
            .where('[business_id+entry_id]')
            .equals([original.business_id, original.journal_entry_id])
            .toArray()
        ).sort((a, b) => a.line_no - b.line_no);
        // The reversal is dated like the entry it cancels, so the original period nets to zero.
        const reversalEntry: JournalEntry = {
          id: reversalJournalId,
          business_id: original.business_id,
          entry_number: `${originalEntry.entry_number}-REV`,
          entry_date: originalEntry.entry_date,
          narration: `Edit of ${original.payment_number}: reversal of previous entry`,
          ref_type: 'reversal',
          ref_id: original.id,
          reversed_by_id: null,
          reverses_id: original.journal_entry_id,
          total_debit_paise: originalEntry.total_credit_paise,
          total_credit_paise: originalEntry.total_debit_paise,
          posted: 1,
          created_at: now,
          updated_at: now,
          entity_version: 1,
        };
        const reversalLines: JournalLine[] = originalLines.map((l, idx) => ({
          id: ulid(),
          business_id: original.business_id,
          entry_id: reversalJournalId,
          line_no: idx + 1,
          account_id: l.account_id,
          debit_paise: l.credit_paise,
          credit_paise: l.debit_paise,
          party_type: l.party_type,
          party_id: l.party_id,
          description: `Reverse: ${l.description}`,
        }));
        const fresh = buildJournalEntry({
          id: newJournalId,
          business_id: original.business_id,
          entry_date: input.payment_date,
          direction: original.direction,
          amount_paise: input.amount_paise,
          cash_or_bank_account_id: input.cash_or_bank_account_id,
          ar_or_ap_account_id: input.ar_or_ap_account_id,
          allocated_paise: input.amount_paise - newAdvanceAmount,
          advance_paise: newAdvanceAmount,
          advance_account_id: advanceAcct?.id ?? null,
          party_type: original.party_type,
          party_id: original.party_id,
          ref_id: original.id,
          narration: `Payment ${original.payment_number} (edited)`,
          reverses_id: null,
          now,
        });

        await this.db.journal_entries.add(reversalEntry);
        await this.db.journal_lines.bulkAdd(reversalLines);
        await this.db.journal_entries.update(original.journal_entry_id, {
          reversed_by_id: reversalJournalId,
          updated_at: now,
        });
        await this.db.journal_entries.add(fresh.entry);
        await this.db.journal_lines.bulkAdd(fresh.lines);
        await this.db.payments.put(updated);
        if (advanceAfter) await this.db.advances.put(advanceAfter);

        const evt = (entity_type: SyncEvent['entity_type'], entity_id: string, operation: string, payload: unknown, entity_version = 1, payload_hash?: string) =>
          this.writeEventPrehashed({
            business_id: original.business_id,
            device_id: input.device_id,
            entity_type,
            entity_id,
            operation,
            entity_version,
            payload,
            payload_hash,
            timestamp: now,
          });
        if (advanceAfter && advanceOp) await evt('advance', advanceAfter.id, advanceOp, advanceAfter, advanceAfter.entity_version);
        await evt('payment', original.id, 'updated', updated, updated.entity_version, updatedHash);
        await evt('journal_entry', reversalEntry.id, 'posted', reversalEntry);
        for (const jl of reversalLines) await evt('journal_line', jl.id, 'created', jl);
        await evt('journal_entry', fresh.entry.id, 'posted', fresh.entry);
        for (const jl of fresh.lines) await evt('journal_line', jl.id, 'created', jl);
        return updated;
      },
    );
    await reconcileAfter(input.business_id, 'payment.edit', { db: this.db });
    log.info('payment', 'payment edited', {
      businessId: input.business_id,
      paymentId: original.id,
      paymentNumber: original.payment_number,
      oldAmountPaise: original.amount_paise,
      newAmountPaise: input.amount_paise,
    });
    return result;
  }

  async listPaymentsForInvoice(
    business_id: string,
    invoice_id: string,
  ): Promise<Payment[]> {
    const rows = await this.db.payments
      .where('business_id')
      .equals(business_id)
      .toArray();
    return rows.filter((p) =>
      p.allocations.some((a) => a.invoice_id === invoice_id),
    );
  }

  async listCustomerPayments(
    business_id: string,
    customer_id: string,
  ): Promise<Payment[]> {
    const rows = await this.db.payments
      .where('[business_id+party_type+party_id]')
      .equals([business_id, 'customer', customer_id])
      .toArray();
    return rows.sort((a, b) =>
      a.payment_date < b.payment_date ? -1 : a.payment_date > b.payment_date ? 1 : 0,
    );
  }

  // Post the cash/card/upi legs of an invoice payment split as one Payment
  // row each. Credit portion is intentionally skipped — the invoice's own
  // balance already carries it. Excess tender (change) is capped: allocations
  // never exceed the invoice's outstanding balance at the moment of posting.
  async postInvoicePayments(input: {
    business_id: string;
    device_id: string;
    invoice_id: string;
    payment_date: string;
    split: InvoicePaymentSplit;
  }): Promise<Payment[]> {
    const invoice = await this.db.invoices.get(input.invoice_id);
    if (!invoice) {
      throw new PaymentValidationError(
        `invoice ${input.invoice_id} not found`,
      );
    }
    if (invoice.business_id !== input.business_id) {
      throw new PaymentValidationError('invoice business_id mismatch');
    }

    const arAccount = await findAccountByCode(
      input.business_id,
      SYSTEM_ACCOUNT_CODES.RECEIVABLE,
      { db: this.db },
    );
    if (!arAccount) {
      throw new PaymentValidationError(
        `Accounts Receivable account (code ${SYSTEM_ACCOUNT_CODES.RECEIVABLE}) not found — run "Repair chart of accounts" in Settings.`,
      );
    }

    const legs: Array<{ method: PaymentMethod; amount: number; accountCode: string }> = [];
    if (input.split.cash_paise > 0) {
      legs.push({ method: 'cash', amount: input.split.cash_paise, accountCode: SYSTEM_ACCOUNT_CODES.CASH });
    }
    if (input.split.card_paise > 0) {
      legs.push({ method: 'card', amount: input.split.card_paise, accountCode: SYSTEM_ACCOUNT_CODES.BANK });
    }
    if (input.split.upi_paise > 0) {
      legs.push({ method: 'upi', amount: input.split.upi_paise, accountCode: SYSTEM_ACCOUNT_CODES.BANK });
    }
    if (legs.length === 0) return [];

    let remainingBalance = invoice.balance_paise;
    const created: Payment[] = [];
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      const allocation = Math.min(leg.amount, remainingBalance);
      if (allocation <= 0) break;

      const account = await findAccountByCode(input.business_id, leg.accountCode, {
        db: this.db,
      });
      if (!account) {
        throw new PaymentValidationError(
          `${leg.method} account (code ${leg.accountCode}) not found — run "Repair chart of accounts".`,
        );
      }

      const payment = await this.createPayment({
        business_id: input.business_id,
        device_id: input.device_id,
        payment_number: `${invoice.invoice_number}-P${i + 1}`,
        payment_date: input.payment_date,
        direction: 'in',
        party_type: 'customer',
        party_id: invoice.customer_id,
        method: leg.method,
        cash_or_bank_account_id: account.id,
        ar_or_ap_account_id: arAccount.id,
        amount_paise: allocation,
        allocations: [{ invoice_id: input.invoice_id, amount_paise: allocation }],
      });
      created.push(payment);
      remainingBalance -= allocation;
    }
    return created;
  }


  private async applyAllocationsToTargets(
    ctx: {
      business_id: string;
      direction: PaymentDirection;
      party_type?: Payment['party_type'];
      party_id?: string;
    },
    allocations: PaymentAllocation[],
    mode: 'apply' | 'reverse',
  ): Promise<void> {
    const sign = mode === 'apply' ? 1 : -1;
    for (const a of allocations) {
      if (ctx.direction === 'in' && a.invoice_id) {
        const inv = await this.db.invoices.get(a.invoice_id);
        if (!inv) {
          throw new PaymentValidationError(
            `invoice ${a.invoice_id} not found`,
          );
        }
        if (inv.business_id !== ctx.business_id) {
          throw new PaymentValidationError('invoice business_id mismatch');
        }
        if (ctx.party_type === 'customer' && ctx.party_id && inv.customer_id !== ctx.party_id) {
          throw new PaymentValidationError('invoice belongs to a different customer');
        }
        if (mode === 'apply' && a.amount_paise > inv.balance_paise) {
          throw new PaymentValidationError(
            `allocation ${a.amount_paise} exceeds invoice ${inv.invoice_number} balance ${inv.balance_paise}`,
          );
        }
        const updated: Invoice = {
          ...inv,
          paid_paise: inv.paid_paise + sign * a.amount_paise,
          balance_paise: inv.balance_paise - sign * a.amount_paise,
          status: computeInvoiceStatus(
            inv,
            inv.paid_paise + sign * a.amount_paise,
            inv.balance_paise - sign * a.amount_paise,
          ),
          updated_at: new Date().toISOString(),
          entity_version: inv.entity_version + 1,
        };
        await this.db.invoices.put(updated);
      } else if (ctx.direction === 'out' && a.bill_id) {
        const bill = await this.db.purchases.get(a.bill_id);
        if (!bill) {
          throw new PaymentValidationError(
            `bill ${a.bill_id} not found`,
          );
        }
        if (bill.business_id !== ctx.business_id) {
          throw new PaymentValidationError('bill business_id mismatch');
        }
        if (ctx.party_type === 'supplier' && ctx.party_id && bill.supplier_id !== ctx.party_id) {
          throw new PaymentValidationError('bill belongs to a different supplier');
        }
        if (mode === 'apply' && a.amount_paise > bill.balance_paise) {
          throw new PaymentValidationError(
            `allocation ${a.amount_paise} exceeds bill ${bill.bill_number} balance ${bill.balance_paise}`,
          );
        }
        const updated: Purchase = {
          ...bill,
          paid_paise: bill.paid_paise + sign * a.amount_paise,
          balance_paise: bill.balance_paise - sign * a.amount_paise,
          status: computePurchaseStatus(
            bill,
            bill.paid_paise + sign * a.amount_paise,
            bill.balance_paise - sign * a.amount_paise,
          ),
          updated_at: new Date().toISOString(),
          entity_version: bill.entity_version + 1,
        };
        await this.db.purchases.put(updated);
      }
    }
  }

  private async writeEventPrehashed(input: {
    business_id: string;
    device_id: string;
    entity_type: SyncEvent['entity_type'];
    entity_id: string;
    operation: string;
    entity_version: number;
    payload: unknown;
    // Optional pre-computed hash. If absent we hash inside the tx via
    // Dexie.waitFor. Callers pre-hash for hot header events (payment, refund)
    // where the payload is already known outside the tx, and let helpers below
    // hash inside for sub-entity events (journal_line) whose ids are minted here.
    payload_hash?: string;
    timestamp: string;
  }): Promise<void> {
    const tail = await this.db.sync_events
      .where('[business_id+timestamp]')
      .between(
        [input.business_id, ''],
        [input.business_id, '￿'],
        true,
        true,
      )
      .reverse()
      .limit(1)
      .toArray();
    const previous_hash = tail[0]?.payload_hash ?? GENESIS_HASH;
    const payload_hash =
      input.payload_hash ??
      (await Dexie.waitFor(sha256Hex(canonicalJson(input.payload))));
    const evt: SyncEvent = {
      event_id: ulid(),
      business_id: input.business_id,
      device_id: input.device_id,
      entity_type: input.entity_type,
      entity_id: input.entity_id,
      operation: input.operation as SyncEvent['operation'],
      entity_version: input.entity_version,
      timestamp: input.timestamp,
      payload: input.payload,
      payload_hash,
      previous_hash,
      sync_status: 'LOCAL_ONLY',
      sync_attempts: 0,
      last_error: null,
      synced_at: null,
      journal_file: null,
    };
    await this.db.sync_events.add(evt);
  }
}

function previewAllocations(
  input: CreatePaymentInput,
): PaymentAllocation[] {
  const out: PaymentAllocation[] = [];
  let sum = 0;
  for (const a of input.allocations) {
    if (!Number.isInteger(a.amount_paise) || a.amount_paise <= 0) {
      throw new PaymentValidationError(
        'allocation amount must be positive integer paise',
      );
    }
    // Exactly one of: invoice_id, bill_id, as_advance must be set per slice.
    const targetCount =
      (a.invoice_id ? 1 : 0) + (a.bill_id ? 1 : 0) + (a.as_advance ? 1 : 0);
    if (targetCount !== 1) {
      throw new PaymentValidationError(
        'allocation must target exactly one of invoice_id, bill_id, or as_advance',
      );
    }
    if (input.direction === 'in' && a.bill_id) {
      throw new PaymentValidationError(
        'inbound payment cannot allocate to bill_id',
      );
    }
    if (input.direction === 'out' && a.invoice_id) {
      throw new PaymentValidationError(
        'outbound payment cannot allocate to invoice_id',
      );
    }
    sum += a.amount_paise;
    out.push({
      invoice_id: a.invoice_id,
      bill_id: a.bill_id,
      // '__PENDING__' is rewritten to the real Advance.id after materialization
      // in createPayment. It never survives to the persisted Payment row.
      advance_id: a.as_advance ? '__PENDING__' : undefined,
      amount_paise: a.amount_paise,
    });
  }
  if (sum > input.amount_paise) {
    throw new PaymentValidationError(
      `over-allocation: SUM(allocations)=${sum} exceeds amount_paise=${input.amount_paise}`,
    );
  }
  // Under-allocation is rejected: the caller must explicitly capture any excess
  // with an { as_advance: true } slice so it lands in Customer/Supplier Advances
  // instead of silently inflating AR/AP with no audit trail.
  if (sum < input.amount_paise) {
    throw new PaymentValidationError(
      `under-allocation: SUM(allocations)=${sum} is less than amount_paise=${input.amount_paise}. ` +
        `To record excess on account, add an { as_advance: true, amount_paise: <excess> } allocation.`,
    );
  }
  return out;
}

function samePaymentRequest(a: Payment, b: Payment): boolean {
  return (
    (a.idempotency_key ?? null) === (b.idempotency_key ?? null) &&
    a.payment_date === b.payment_date &&
    a.direction === b.direction &&
    a.party_type === b.party_type &&
    a.party_id === b.party_id &&
    a.method === b.method &&
    (a.bank_name ?? null) === (b.bank_name ?? null) &&
    a.account_id === b.account_id &&
    a.amount_paise === b.amount_paise &&
    JSON.stringify(a.allocations) === JSON.stringify(b.allocations)
  );
}

function validateCreateInput(input: CreatePaymentInput): void {
  if (!Number.isInteger(input.amount_paise) || input.amount_paise <= 0) {
    throw new PaymentValidationError('amount_paise must be positive integer');
  }
  if (input.allocations.length === 0) {
    throw new PaymentValidationError('at least one allocation required');
  }
  if (!input.cash_or_bank_account_id || !input.ar_or_ap_account_id) {
    throw new PaymentValidationError(
      'cash_or_bank_account_id and ar_or_ap_account_id required',
    );
  }
}

function buildJournalEntry(args: {
  id: string;
  business_id: string;
  entry_date: string;
  direction: PaymentDirection;
  amount_paise: number;
  cash_or_bank_account_id: string;
  ar_or_ap_account_id: string;
  // Split of amount_paise: allocated portion settles AR/AP, advance portion
  // goes to CUSTOMER_ADVANCE/SUPPLIER_ADVANCE. allocated + advance === amount.
  // When advance_paise is 0, collapses to the classic 2-line entry.
  allocated_paise: number;
  advance_paise: number;
  advance_account_id: string | null;
  party_type: PartyType;
  party_id: string;
  ref_id: string;
  narration: string;
  reverses_id: string | null;
  now: string;
}): { entry: JournalEntry; lines: JournalLine[] } {
  const now = args.now;
  const cashAccount = args.cash_or_bank_account_id;
  const arApAccount = args.ar_or_ap_account_id;

  const entry: JournalEntry = {
    id: args.id,
    business_id: args.business_id,
    entry_number: `JE-${args.id.slice(-8)}`,
    entry_date: args.entry_date,
    narration: args.narration,
    ref_type: 'payment',
    ref_id: args.ref_id,
    reversed_by_id: null,
    reverses_id: args.reverses_id,
    total_debit_paise: args.amount_paise,
    total_credit_paise: args.amount_paise,
    posted: 1,
    created_at: now,
    updated_at: now,
    entity_version: 1,
  };

  const lines: JournalLine[] = [];
  let lineNo = 1;
  // direction 'in':  Dr Cash        Cr AR (allocated) + Cr CustomerAdvance (excess)
  // direction 'out': Dr AP (alloc) + Dr SupplierAdvance (excess)  Cr Cash
  if (args.direction === 'in') {
    lines.push({
      id: ulid(),
      business_id: args.business_id,
      entry_id: entry.id,
      line_no: lineNo++,
      account_id: cashAccount,
      debit_paise: args.amount_paise,
      credit_paise: 0,
      party_type: null,
      party_id: null,
      description: 'Cash/Bank received',
    });
    if (args.allocated_paise > 0) {
      lines.push({
        id: ulid(),
        business_id: args.business_id,
        entry_id: entry.id,
        line_no: lineNo++,
        account_id: arApAccount,
        debit_paise: 0,
        credit_paise: args.allocated_paise,
        party_type: args.party_type,
        party_id: args.party_id,
        description: 'Accounts Receivable cleared',
      });
    }
    if (args.advance_paise > 0) {
      lines.push({
        id: ulid(),
        business_id: args.business_id,
        entry_id: entry.id,
        line_no: lineNo++,
        account_id: args.advance_account_id!,
        debit_paise: 0,
        credit_paise: args.advance_paise,
        party_type: args.party_type,
        party_id: args.party_id,
        description: 'Customer advance received',
      });
    }
  } else {
    if (args.allocated_paise > 0) {
      lines.push({
        id: ulid(),
        business_id: args.business_id,
        entry_id: entry.id,
        line_no: lineNo++,
        account_id: arApAccount,
        debit_paise: args.allocated_paise,
        credit_paise: 0,
        party_type: args.party_type,
        party_id: args.party_id,
        description: 'Accounts Payable settled',
      });
    }
    if (args.advance_paise > 0) {
      lines.push({
        id: ulid(),
        business_id: args.business_id,
        entry_id: entry.id,
        line_no: lineNo++,
        account_id: args.advance_account_id!,
        debit_paise: args.advance_paise,
        credit_paise: 0,
        party_type: args.party_type,
        party_id: args.party_id,
        description: 'Supplier advance paid',
      });
    }
    lines.push({
      id: ulid(),
      business_id: args.business_id,
      entry_id: entry.id,
      line_no: lineNo++,
      account_id: cashAccount,
      debit_paise: 0,
      credit_paise: args.amount_paise,
      party_type: null,
      party_id: null,
      description: 'Cash/Bank paid',
    });
  }

  return { entry, lines };
}

function computeInvoiceStatus(
  inv: Invoice,
  newPaid: number,
  newBalance: number,
): Invoice['status'] {
  if (inv.status === 'cancelled') return 'cancelled';
  if (newBalance <= 0 && newPaid >= inv.total_paise) return 'paid';
  if (newPaid > 0) return 'partial';
  return inv.status === 'draft' ? 'draft' : 'issued';
}

function computePurchaseStatus(
  bill: Purchase,
  newPaid: number,
  newBalance: number,
): Purchase['status'] {
  if (bill.status === 'cancelled') return 'cancelled';
  if (newBalance <= 0 && newPaid >= bill.total_paise) return 'paid';
  if (newPaid > 0) return 'partial';
  return bill.status;
}
