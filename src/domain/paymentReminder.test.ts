import { describe, expect, it } from 'vitest';
import {
  buildPaymentReminderMessage,
  buildReminderSmsUrl,
  buildReminderWhatsAppUrl,
  toReminderPhone,
} from './paymentReminder';

const base = {
  customerName: 'Print Aim',
  businessName: 'Tiger Marketing',
  totalDuePaise: 2542000,
  today: '2026-12-21',
  invoices: [
    { invoiceNumber: '7786', dueDate: '2026-12-11', outstandingPaise: 850500 },
    { invoiceNumber: '7759', dueDate: '2026-11-17', outstandingPaise: 822800 },
    { invoiceNumber: '7999', dueDate: '2027-01-05', outstandingPaise: 100 },
    { invoiceNumber: 'PAID', dueDate: '2026-11-01', outstandingPaise: 0 },
  ],
};

describe('payment reminder', () => {
  it('writes the total, lists open invoices oldest due first and flags overdue ones', () => {
    const msg = buildPaymentReminderMessage(base);
    expect(msg).toContain('Dear Print Aim,');
    expect(msg).toContain('₹25,420.00 is pending with Tiger Marketing');
    expect(msg).not.toContain('PAID');
    expect(msg.indexOf('7759')).toBeLessThan(msg.indexOf('7786'));
    expect(msg).toContain('- 7759: ₹8,228.00 (due 17-Nov-26, overdue)');
    expect(msg).toContain('- 7999: ₹1.00 (due 05-Jan-27)');
  });

  it('caps the invoice list', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      invoiceNumber: `INV${i}`, dueDate: '2026-12-01', outstandingPaise: 100,
    }));
    expect(buildPaymentReminderMessage({ ...base, invoices: many })).toContain('- and 4 more');
  });

  it('normalises Indian mobile numbers and rejects bad ones', () => {
    expect(toReminderPhone('77930 40577')).toBe('917793040577');
    expect(toReminderPhone('+91 77930-40577')).toBe('917793040577');
    expect(toReminderPhone('12345')).toBeNull();
    expect(toReminderPhone('')).toBeNull();
    expect(toReminderPhone(undefined)).toBeNull();
  });

  it('builds WhatsApp and SMS links, or null without a valid number', () => {
    expect(buildReminderWhatsAppUrl('7793040577', 'hi there')).toBe('https://wa.me/917793040577?text=hi%20there');
    expect(buildReminderSmsUrl('7793040577', 'hi there')).toBe('sms:+917793040577?&body=hi%20there');
    expect(buildReminderWhatsAppUrl('abc', 'x')).toBeNull();
    expect(buildReminderSmsUrl('', 'x')).toBeNull();
  });
});
