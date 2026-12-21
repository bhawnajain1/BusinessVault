import { formatDmy } from '../lib/date';

export interface ReminderInvoice {
  invoiceNumber: string;
  /** YYYY-MM-DD, or null when the invoice has no due date. */
  dueDate: string | null;
  outstandingPaise: number;
}

export interface PaymentReminderInput {
  customerName: string;
  businessName: string;
  totalDuePaise: number;
  invoices: ReminderInvoice[];
  /** YYYY-MM-DD used to decide which invoices are overdue. */
  today: string;
}

const MAX_LISTED_INVOICES = 8;

function formatInr(paise: number): string {
  return `₹${new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(paise / 100)}`;
}

/** Digits with country code, or null if the number cannot be dialled. */
export function toReminderPhone(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return null;
}

export function buildPaymentReminderMessage(input: PaymentReminderInput): string {
  const open = input.invoices
    .filter((i) => i.outstandingPaise > 0)
    .sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? ''));
  const lines = [
    `Dear ${input.customerName || 'Customer'},`,
    '',
    `This is a gentle reminder that ${formatInr(input.totalDuePaise)} is pending with ${input.businessName || 'us'}.`,
  ];
  if (open.length > 0) {
    lines.push('', 'Pending invoices:');
    for (const inv of open.slice(0, MAX_LISTED_INVOICES)) {
      const overdue = inv.dueDate !== null && inv.dueDate < input.today;
      const due = inv.dueDate ? ` (due ${formatDmy(inv.dueDate)}${overdue ? ', overdue' : ''})` : '';
      lines.push(`- ${inv.invoiceNumber}: ${formatInr(inv.outstandingPaise)}${due}`);
    }
    if (open.length > MAX_LISTED_INVOICES) {
      lines.push(`- and ${open.length - MAX_LISTED_INVOICES} more`);
    }
  }
  lines.push('', 'Kindly arrange the payment at the earliest. Please ignore this message if you have already paid.', '', 'Thank you.');
  return lines.join('\n');
}

export function buildReminderWhatsAppUrl(phone: string | null | undefined, message: string): string | null {
  const digits = toReminderPhone(phone);
  return digits ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}` : null;
}

export function buildReminderSmsUrl(phone: string | null | undefined, message: string): string | null {
  const digits = toReminderPhone(phone);
  // `?&body=` is understood by both iOS/macOS Messages and Android.
  return digits ? `sms:+${digits}?&body=${encodeURIComponent(message)}` : null;
}
