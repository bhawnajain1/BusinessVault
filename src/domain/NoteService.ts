import { ulid } from 'ulid';
import { db as defaultDb } from '../db';
import type { BusinessVaultDB } from '../db/database';
import type {
  GstNote,
  GstNoteLine,
  JournalEntry,
  JournalLine,
} from '../db/types';
import { SYSTEM_ACCOUNT_CODES, findAccountByCode } from './coa';
import { isInterstate, roundOffToNearestRupee, splitTax } from './gst';
import { financialYearForDate } from './gstReporting/periods';
import { appendSyncEvent } from './syncEventLog';

/**
 * Debit / Credit notes (value-only adjustments, no stock movement).
 *
 * User-facing rules:
 *   SALES     debit note  -> ADDS to sales      credit note -> LESSENS sales
 *   PURCHASE  debit note  -> LESSENS purchases  credit note -> ADDS to purchases
 *
 * Storage reuses the existing `gst_notes` store so GST reporting, audit and
 * backup-restore keep working. The GST engine signs CREDIT_NOTE as -1 and
 * DEBIT_NOTE as +1 on BOTH sides, so on the purchase side the user-facing label
 * is the opposite of the stored `note_type`:
 *
 *   side      user label   stored direction/note_type   effect on side total
 *   SALES     debit        OUTWARD / DEBIT_NOTE         +
 *   SALES     credit       OUTWARD / CREDIT_NOTE        -
 *   PURCHASE  debit        INWARD  / CREDIT_NOTE        -
 *   PURCHASE  credit       INWARD  / DEBIT_NOTE         +
 *
 * `noteLabel()` / `noteEffectSign()` are the only places that know this.
 */

export type NoteSide = 'SALES' | 'PURCHASE';
export type NoteKind = 'DEBIT' | 'CREDIT';

export class NoteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoteValidationError';
  }
}

export function noteSideOf(note: Pick<GstNote, 'direction'>): NoteSide {
  return note.direction === 'OUTWARD' ? 'SALES' : 'PURCHASE';
}

/** The label the user sees (Debit / Credit) for a stored note. */
export function noteKindOf(note: Pick<GstNote, 'direction' | 'note_type'>): NoteKind {
  const stored: NoteKind = note.note_type === 'DEBIT_NOTE' ? 'DEBIT' : 'CREDIT';
  if (note.direction === 'OUTWARD') return stored;
  return stored === 'DEBIT' ? 'CREDIT' : 'DEBIT';
}

export function noteLabel(note: Pick<GstNote, 'direction' | 'note_type'>): string {
  return noteKindOf(note) === 'DEBIT' ? 'Debit Note' : 'Credit Note';
}

/** +1 when the note increases sales/purchases, -1 when it lessens them. */
export function noteEffectSign(note: Pick<GstNote, 'note_type'>): 1 | -1 {
  return note.note_type === 'DEBIT_NOTE' ? 1 : -1;
}

function storedType(side: NoteSide, kind: NoteKind): GstNote['note_type'] {
  if (side === 'SALES') return kind === 'DEBIT' ? 'DEBIT_NOTE' : 'CREDIT_NOTE';
  return kind === 'DEBIT' ? 'CREDIT_NOTE' : 'DEBIT_NOTE';
}

function numberPrefix(side: NoteSide, kind: NoteKind): string {
  const base = kind === 'DEBIT' ? 'DN' : 'CN';
  return side === 'SALES' ? base : `P${base}`;
}

export interface NoteLineInput {
  description: string;
  hsn?: string;
  /** Taxable value (before GST) in paise. Must be > 0. */
  amount_paise: number;
  tax_rate_bps: number;
}

export interface CreateNoteInput {
  business_id: string;
  device_id: string;
  side: NoteSide;
  kind: NoteKind;
  party_id: string;
  note_date: string;
  /** Optional; auto-allocated (DN-000001 / CN-000001 / PDN- / PCN-) when blank. */
  note_number?: string;
  reason: string;
  /** Optional original invoice (SALES) or purchase bill (PURCHASE). */
  original_id?: string | null;
  /** Round the total to the nearest rupee (default true, like invoices). */
  round_off?: boolean;
  lines: NoteLineInput[];
}

export interface NoteServiceDeps {
  db?: BusinessVaultDB;
  now?: () => string;
}

export class NoteService {
  private readonly db: BusinessVaultDB;
  private readonly now: () => string;

  constructor(deps: NoteServiceDeps = {}) {
    this.db = deps.db ?? (defaultDb as unknown as BusinessVaultDB);
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async nextNumber(businessId: string, side: NoteSide, kind: NoteKind): Promise<string> {
    const direction = side === 'SALES' ? 'OUTWARD' : 'INWARD';
    const type = storedType(side, kind);
    const prefix = numberPrefix(side, kind);
    const rows = await this.db.gst_notes.where('business_id').equals(businessId).toArray();
    let max = 0;
    for (const row of rows) {
      if (row.direction !== direction || row.note_type !== type) continue;
      const m = new RegExp(`^${prefix}-(\\d+)$`).exec(row.note_number);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return `${prefix}-${String(max + 1).padStart(6, '0')}`;
  }

  async createNote(input: CreateNoteInput): Promise<GstNote> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.note_date)) {
      throw new NoteValidationError('A valid note date is required');
    }
    if (!input.reason.trim()) throw new NoteValidationError('Reason is required');
    if (!input.lines.length) throw new NoteValidationError('Add at least one line');
    for (const l of input.lines) {
      if (!l.description.trim()) throw new NoteValidationError('Every line needs a description');
      if (!Number.isSafeInteger(l.amount_paise) || l.amount_paise <= 0) {
        throw new NoteValidationError('Every line needs an amount greater than zero');
      }
      if (!Number.isSafeInteger(l.tax_rate_bps) || l.tax_rate_bps < 0) {
        throw new NoteValidationError('Invalid GST rate');
      }
    }

    const { business_id: businessId } = input;
    const direction: GstNote['direction'] = input.side === 'SALES' ? 'OUTWARD' : 'INWARD';
    const noteType = storedType(input.side, input.kind);
    const isDebitSide = noteEffectSign({ note_type: noteType }) === 1;

    const [receivable, payable, sales, purchases, outCgst, outSgst, outIgst, outCess,
      inCgst, inSgst, inIgst, inCess, roundOffAcct] = await Promise.all([
      SYSTEM_ACCOUNT_CODES.RECEIVABLE, SYSTEM_ACCOUNT_CODES.PAYABLE,
      SYSTEM_ACCOUNT_CODES.SALES_REVENUE, SYSTEM_ACCOUNT_CODES.PURCHASES,
      SYSTEM_ACCOUNT_CODES.OUTPUT_CGST, SYSTEM_ACCOUNT_CODES.OUTPUT_SGST,
      SYSTEM_ACCOUNT_CODES.OUTPUT_IGST, SYSTEM_ACCOUNT_CODES.OUTPUT_CESS,
      SYSTEM_ACCOUNT_CODES.INPUT_CGST, SYSTEM_ACCOUNT_CODES.INPUT_SGST,
      SYSTEM_ACCOUNT_CODES.INPUT_IGST, SYSTEM_ACCOUNT_CODES.INPUT_CESS,
      SYSTEM_ACCOUNT_CODES.ROUND_OFF,
    ].map((code) => findAccountByCode(businessId, code, { db: this.db })));

    const now = this.now();
    const noteId = ulid();
    const entryId = ulid();

    return this.db.transaction(
      'rw',
      [
        this.db.businesses, this.db.customers, this.db.suppliers,
        this.db.invoices, this.db.purchases, this.db.gst_notes,
        this.db.journal_entries, this.db.journal_lines,
        this.db.audit_log, this.db.sync_events,
      ],
      async () => {
        const business = await this.db.businesses.get(businessId);
        if (!business) throw new NoteValidationError('Business not found');
        const party = input.side === 'SALES'
          ? await this.db.customers.get(input.party_id)
          : await this.db.suppliers.get(input.party_id);
        if (!party || party.business_id !== businessId) {
          throw new NoteValidationError(
            input.side === 'SALES' ? 'Customer not found' : 'Supplier not found',
          );
        }

        let originalType: GstNote['original_source_entity_type'] = null;
        if (input.original_id) {
          if (input.side === 'SALES') {
            const inv = await this.db.invoices.get(input.original_id);
            if (!inv || inv.business_id !== businessId || inv.customer_id !== input.party_id) {
              throw new NoteValidationError('Original invoice does not belong to this customer');
            }
            originalType = 'INVOICE';
          } else {
            const bill = await this.db.purchases.get(input.original_id);
            if (!bill || bill.business_id !== businessId || bill.supplier_id !== input.party_id) {
              throw new NoteValidationError('Original bill does not belong to this supplier');
            }
            originalType = 'PURCHASE';
          }
        }

        const noteNumber = (input.note_number ?? '').trim()
          || await this.nextNumber(businessId, input.side, input.kind);
        const dupes = await this.db.gst_notes
          .where('[business_id+direction+note_number]')
          .equals([businessId, direction, noteNumber])
          .toArray();
        if (dupes.some((r) => r.note_type === noteType
          && financialYearForDate(r.note_date) === financialYearForDate(input.note_date))) {
          throw new NoteValidationError(`Note number ${noteNumber} is already used`);
        }

        const interstate = isInterstate(business.state_code, party.state_code);
        const lines: GstNoteLine[] = input.lines.map((l, i) => {
          const split = splitTax(l.amount_paise, l.tax_rate_bps, interstate);
          const tax = split.cgst_paise + split.sgst_paise + split.igst_paise;
          return {
            id: ulid(),
            line_no: i + 1,
            description: l.description.trim(),
            hsn: (l.hsn ?? '').trim(),
            qty_micros: 1_000_000,
            tax_rate_bps: l.tax_rate_bps,
            taxable_paise: l.amount_paise,
            igst_paise: split.igst_paise,
            cgst_paise: split.cgst_paise,
            sgst_paise: split.sgst_paise,
            cess_paise: 0,
            line_total_paise: l.amount_paise + tax,
            taxability: l.tax_rate_bps > 0 ? 'TAXABLE' : 'NIL_RATED',
            goods_or_service: 'GOODS',
            cess_rate_bps: 0,
            snapshot_source: 'NATIVE',
          };
        });
        const sum = (k: 'taxable_paise' | 'igst_paise' | 'cgst_paise' | 'sgst_paise' | 'cess_paise') =>
          lines.reduce((s, l) => s + l[k], 0);
        const taxable = sum('taxable_paise');
        const igst = sum('igst_paise');
        const cgst = sum('cgst_paise');
        const sgst = sum('sgst_paise');
        const cess = sum('cess_paise');
        const preRoundTotal = taxable + igst + cgst + sgst + cess;
        const rounding = input.round_off === false
          ? { final_paise: preRoundTotal, round_off_paise: 0 }
          : roundOffToNearestRupee(preRoundTotal);
        const total = rounding.final_paise;

        const note: GstNote = {
          id: noteId,
          business_id: businessId,
          direction,
          note_type: noteType,
          note_number: noteNumber,
          note_date: input.note_date,
          party_id: input.party_id,
          place_of_supply: party.state_code,
          is_interstate: interstate ? 1 : 0,
          supplier_state_code: input.side === 'SALES' ? business.state_code : party.state_code,
          original_source_entity_type: originalType,
          original_source_entity_id: input.original_id ?? null,
          lines_json: JSON.stringify(lines),
          taxable_paise: taxable,
          igst_paise: igst,
          cgst_paise: cgst,
          sgst_paise: sgst,
          cess_paise: cess,
          pre_round_total_paise: preRoundTotal,
          round_off_paise: rounding.round_off_paise,
          total_paise: total,
          created_at: now,
          updated_at: now,
          entity_version: 1,
        };

        // ---- journal -----------------------------------------------------
        // SALES  debit  : Dr Receivable total      / Cr Sales taxable + Output GST
        // SALES  credit : Dr Sales taxable + GST   / Cr Receivable total
        // PURCH  credit : Dr Purchases + Input GST / Cr Payable total   (adds)
        // PURCH  debit  : Dr Payable total         / Cr Purchases + Input GST (lessens)
        const partyAcct = input.side === 'SALES' ? receivable : payable;
        const baseAcct = input.side === 'SALES' ? sales : purchases;
        const taxAccts = input.side === 'SALES'
          ? { cgst: outCgst, sgst: outSgst, igst: outIgst, cess: outCess }
          : { cgst: inCgst, sgst: inSgst, igst: inIgst, cess: inCess };
        if (!partyAcct || !baseAcct) {
          throw new NoteValidationError('Chart of accounts is incomplete — run "Repair chart of accounts".');
        }
        const taxParts: Array<[keyof typeof taxAccts, number, string]> = [
          ['cgst', cgst, 'CGST'], ['sgst', sgst, 'SGST'], ['igst', igst, 'IGST'], ['cess', cess, 'Cess'],
        ];
        // Party control account is debited when the receivable grows (sales
        // debit) or the payable shrinks (purchase debit); otherwise credited.
        const partyDebit = input.side === 'SALES' ? isDebitSide : !isDebitSide;
        const label = `${input.side === 'SALES' ? 'Sales' : 'Purchase'} ${input.kind === 'DEBIT' ? 'debit' : 'credit'} note ${noteNumber}`;
        const jl: JournalLine[] = [];
        const line = (acctId: string, debit: number, credit: number, desc: string, party: boolean) => jl.push({
          id: ulid(), business_id: businessId, entry_id: entryId, line_no: jl.length + 1,
          account_id: acctId, debit_paise: debit, credit_paise: credit,
          party_type: party ? (input.side === 'SALES' ? 'customer' : 'supplier') : null,
          party_id: party ? input.party_id : null, description: desc,
        });
        line(partyAcct.id, partyDebit ? total : 0, partyDebit ? 0 : total, label, true);
        line(baseAcct.id, partyDebit ? 0 : taxable, partyDebit ? taxable : 0, `${label} (value)`, false);
        for (const [key, amount, name] of taxParts) {
          if (amount <= 0) continue;
          const acct = taxAccts[key];
          if (!acct) throw new NoteValidationError(`GST account for ${name} is missing — run "Repair chart of accounts".`);
          line(acct.id, partyDebit ? 0 : amount, partyDebit ? amount : 0, `${label} (${name})`, false);
        }
        // Round off: the party line carries the rounded total, value + GST carry
        // the pre-round amounts; the difference goes to Round Off (4900).
        const gap = jl.reduce((s, l) => s + l.debit_paise - l.credit_paise, 0);
        if (gap !== 0) {
          if (!roundOffAcct) throw new NoteValidationError('Round Off account (4900) missing — run "Repair chart of accounts".');
          line(roundOffAcct.id, gap < 0 ? -gap : 0, gap > 0 ? gap : 0, `${label} (round off)`, false);
        }
        const debits = jl.reduce((s, l) => s + l.debit_paise, 0);
        const credits = jl.reduce((s, l) => s + l.credit_paise, 0);
        if (debits !== credits) throw new NoteValidationError(`Journal not balanced: ${debits} vs ${credits}`);
        const je: JournalEntry = {
          id: entryId, business_id: businessId,
          entry_number: `JE-${noteNumber}`, entry_date: input.note_date,
          narration: `${label}: ${input.reason.trim()}`,
          ref_type: 'adjustment', ref_id: noteId, reversed_by_id: null, reverses_id: null,
          total_debit_paise: debits, total_credit_paise: credits, posted: 1,
          created_at: now, updated_at: now, entity_version: 1,
        };

        await this.db.gst_notes.add(note);
        await this.db.journal_entries.add(je);
        await this.db.journal_lines.bulkAdd(jl);

        const audit = {
          id: ulid(), business_id: businessId, device_id: input.device_id,
          actor: `device:${input.device_id}`, action: 'gst_note.saved',
          entity_type: 'gst_note', entity_id: noteId, before: null,
          after: { ...note, reason: input.reason.trim(), journal_entry_id: entryId }, at: now,
        };
        await this.db.audit_log.add(audit);

        const ev = (entityType: 'gst_note' | 'journal_entry' | 'journal_line', entityId: string, payload: unknown) =>
          appendSyncEvent(this.db, {
            businessId, deviceId: input.device_id, entityType, entityId,
            operation: entityType === 'journal_entry' ? 'posted' : 'created',
            entityVersion: 1, timestamp: now, payload,
          });
        await ev('gst_note', noteId, { row: note, audit });
        await ev('journal_entry', entryId, je);
        for (const l of jl) await ev('journal_line', l.id, l);
        return note;
      },
    );
  }
}
