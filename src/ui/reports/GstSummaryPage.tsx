import { Fragment, useEffect, useRef, useState, type ReactNode, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, BarChart3, Calculator, Calendar, CheckCircle2, ChevronDown, ChevronRight, CircleDollarSign, MinusCircle, XCircle, ClipboardCheck, Download, FileSpreadsheet, Info, Landmark, PackageCheck, ReceiptIndianRupee, Save, ShieldCheck, ShoppingBag, TableProperties } from 'lucide-react';
import { gstMonthlyReportService } from '../../domain/gstReporting';
import type { GstMonthlyReportService, SaveGstDocumentMetadataInput, ReviewGstItcInput, SaveGstProfileInput, SaveGstNoteInput } from '../../domain/gstReporting/GstMonthlyReportService';
import { downloadGstr1CaWorkbook, downloadMonthlyGstExcel, downloadMonthlyGstCsv, downloadMonthlyGstPdf, downloadMonthlyGstJson, downloadPurchaseCaWorkbook } from '../../domain/gstReporting/exports';
import { financialYearForDate, monthPeriod, precedingFinancialYear, quarterPeriod } from '../../domain/gstReporting/periods';
import { gstProfileReadiness, type GstProfileIssueCode } from '../../domain/gstReporting/profileReadiness';
import { taxTotalPaise, type GstAmounts, type GstAmountKey, type GstMonthlySources, type GstSummary, type MonthlyGstCalculation, type NormalizedGstDocument, type BooksItcStatus, type BooksItcRow } from '../../domain/gstReporting/types';
import { isValidGstin } from '../../lib/gst';
import { setCurrentBusinessId } from '../../lib/business';
import { useActiveBusiness } from '../hooks/useActiveBusiness';
import { money, toDateString } from './reportUtils';
import { log } from '../../lib/log';
import { formatDmy } from '../../lib/date';
import GstDataTable from './gst/table/GstDataTable';
import GstMonthlyChart from './gst/GstMonthlyChart';
import './gstReports.css';

type Workspace = Awaited<ReturnType<GstMonthlyReportService['loadWorkspace']>> & {
  itcSourcePurchases?: GstMonthlySources['purchases'];
  itcEntries?: GstMonthlySources['itcEntries'];
  auditLog?: Array<{ id: string; action: string; entity_type: string; entity_id: string; at: string; actor: string; before: unknown; after: unknown }>;
};
type SavedCalculation = MonthlyGstCalculation & { savedReportRunId?: string; savedStatus?: 'REVIEWED' | 'FINALIZED_WORKING' };
type ItcSource = Pick<NormalizedGstDocument, 'source_entity_type' | 'source_entity_id' | 'document_number' | 'document_date' | 'igst_paise' | 'cgst_paise' | 'sgst_paise' | 'cess_paise'>;
const tabs = ['Monthly Overview', 'GSTR-1 Working', 'Purchase / Books ITC', 'Draft GSTR-3B', 'Validation Issues', 'Source Transactions', 'Saved Reviews / Audit'] as const;
type Tab = typeof tabs[number];
const tabLabels: Record<Tab, string> = {
  'Monthly Overview': 'Overview',
  'GSTR-1 Working': 'GSTR-1 Working',
  'Purchase / Books ITC': 'Purchases & ITC',
  'Draft GSTR-3B': 'Draft GSTR-3B',
  'Validation Issues': 'Validation',
  'Source Transactions': 'Source Transactions',
  'Saved Reviews / Audit': 'Saved Reports / Audit',
};
const amounts: Array<[GstAmountKey, string]> = [['taxable_paise', 'Taxable'], ['igst_paise', 'IGST'], ['cgst_paise', 'CGST'], ['sgst_paise', 'SGST / UTGST'], ['cess_paise', 'Cess'], ['round_off_paise', 'Round-off'], ['total_paise', 'Document value']];
const itcStatuses: BooksItcStatus[] = ['UNREVIEWED', 'ELIGIBLE_IN_BOOKS', 'INELIGIBLE', 'TEMPORARILY_REVERSED', 'PERMANENTLY_REVERSED', 'RECLAIMABLE', 'RECLAIMED'];
const control = 'block w-full border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-900';
const button = 'border border-slate-300 rounded px-3 py-2 text-sm hover:bg-slate-100 disabled:opacity-50';
const linkButton = 'text-indigo-700 underline rounded px-1 py-1 focus-visible:outline focus-visible:outline-2';
// Zero amounts stay clickable but read as muted text, so real figures stand out.
const zeroButton = 'text-slate-400 rounded px-1 py-1 hover:text-indigo-700 focus-visible:outline focus-visible:outline-2';

const Table = GstDataTable;

function integer(value: FormDataEntryValue | null, label: string, signed = false): number {
  if (typeof value !== 'string' || !(signed ? /^-?\d+$/ : /^\d+$/).test(value)) throw new Error(`${label} must be integer paise${signed ? ' (negative allowed)' : ' (nonnegative)'}.`);
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error(`${label} exceeds the safe integer range.`);
  return result;
}

function rupeesToPaise(value: FormDataEntryValue | null, label: string): number {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(value.trim())) throw new Error(`${label} must be a nonnegative rupee amount with at most two decimal places.`);
  const [whole, fraction = ''] = value.trim().split('.');
  const paise = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (paise > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label} exceeds the safe integer range.`);
  return Number(paise);
}

function paiseToRupees(paise: number | undefined): string {
  if (paise === undefined) return '';
  return `${Math.trunc(paise / 100)}.${String(paise % 100).padStart(2, '0')}`;
}

function editable<T extends { id: string; created_at: string; updated_at: string; entity_version: number }>(row: T) {
  const { created_at: _created, updated_at: _updated, entity_version, ...values } = row;
  return { ...values, expectedVersion: entity_version };
}

// Prefilled editor values when no persisted profile exists. These are only
// suggestions until saved; the page never calculates against them.
function suggestedProfile(businessId: string, business: { gstin?: string | null; name?: string; state_code?: string } | undefined, financialYear: string, frequency: 'MONTHLY' | 'QRMP'): SaveGstProfileInput {
  return {
    business_id: businessId, gstin: business?.gstin ?? '', legal_name: business?.name ?? '', state_code: business?.state_code ?? '',
    registration_type: 'REGULAR', registration_start_date: null, registration_end_date: null,
    filing_frequency: frequency, gst_reporting_enabled: 1, effective_from: `${financialYear.slice(0, 4)}-04-01`, effective_to: null, active: 1,
  };
}

// Problems that mean no saved profile covers the selected periods at all.
const COVERAGE_CODES: GstProfileIssueCode[] = ['GST_PROFILE_MISSING', 'GST_PROFILE_INACTIVE', 'GST_PROFILE_MULTIPLE', 'GST_PROFILE_EFFECTIVE_DATE_GAP', 'GST_REGISTRATION_DATE_GAP'];

function outputGstSourceIds(result: MonthlyGstCalculation): string[] {
  return result.outwardDocuments.filter(d => d.included && !d.reverse_charge && !['UNCLASSIFIED', 'UNCLASSIFIED_INVALID_GSTIN', 'ECO_9_5_SUPPLIER', 'NIL_RATED', 'EXEMPT', 'NON_GST'].includes(d.classification)
    && taxTotalPaise(d) !== 0).map(d => d.source_entity_id);
}

function itcContribution(row: BooksItcRow, component: string): number {
  switch (component) {
    case 'TOTAL_BOOKS_TAX': return row.books_tax_paise;
    case 'UNREVIEWED': return row.unreviewed_paise ?? (row.status === component ? row.books_tax_paise : 0);
    case 'INELIGIBLE': return row.status === component ? row.books_tax_paise : 0;
    case 'ELIGIBLE_IN_BOOKS': return row.eligible_paise - row.reclaimed_paise;
    case 'TEMPORARILY_REVERSED': return row.temporarily_reversed_paise;
    case 'PERMANENTLY_REVERSED': return row.permanently_reversed_paise;
    case 'RECLAIMABLE': return row.reclaimable_paise;
    case 'RECLAIMED': return row.reclaimed_paise;
    case 'NET_APPROVED': return row.approved_paise;
    default: return 0;
  }
}

function itcSources(result: MonthlyGstCalculation, component: string, key: GstAmountKey): string[] {
  const head = key.slice(0, -6).toUpperCase();
  return result.booksItcRows.filter(row => row.tax_head === head && itcContribution(row, component) !== 0).map(row => row.source_entity_id);
}

function approvedBooksItcSourceIds(result: MonthlyGstCalculation): string[] {
  const contributingHeads = new Set(['IGST', 'CGST', 'SGST', 'CESS'].filter(head => result.totals.booksItc.NET_APPROVED[`${head.toLowerCase()}_paise` as keyof GstAmounts] !== 0));
  return result.booksItcRows.filter(row => contributingHeads.has(row.tax_head) && row.approved_paise !== 0).map(row => row.source_entity_id);
}

function indicativeLiabilitySourceIds(result: MonthlyGstCalculation): string[] {
  const contributingHeads = new Set(['IGST', 'CGST', 'SGST', 'CESS'].filter(head => result.totals.indicativeWorkingBalance[`${head.toLowerCase()}_paise` as keyof GstAmounts] !== 0));
  return [...result.outwardDocuments.filter(d => outputGstSourceIds(result).includes(d.source_entity_id) && [...contributingHeads].some(head => d[`${head.toLowerCase()}_paise` as keyof GstAmounts] !== 0)).map(d => d.source_entity_id), ...result.inwardDocuments.filter(d => d.included && d.classification === 'RCM' && [...contributingHeads].some(head => d[`${head.toLowerCase()}_paise` as keyof GstAmounts] !== 0)).map(d => d.source_entity_id), ...result.booksItcRows.filter(row => contributingHeads.has(row.tax_head) && row.approved_paise !== 0).map(row => row.source_entity_id)];
}

function sumAmounts(results: MonthlyGstCalculation[], select: (result: MonthlyGstCalculation) => GstAmounts): GstAmounts {
  const total: GstAmounts = { taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, pre_round_total_paise: 0, round_off_paise: 0, total_paise: 0 };
  for (const result of results) {
    const amounts = select(result);
    for (const [key] of Object.entries(total) as Array<[GstAmountKey, number]>) total[key] += amounts[key];
  }
  return total;
}

function sumSummary(results: MonthlyGstCalculation[], select: (result: MonthlyGstCalculation) => GstSummary): GstSummary {
  const total = sumAmounts(results, select) as GstSummary;
  total.document_count = results.reduce((sum, result) => sum + select(result).document_count, 0);
  total.party_count = results.reduce((sum, result) => sum + select(result).party_count, 0);
  total.detail_row_count = results.reduce((sum, result) => sum + select(result).detail_row_count, 0);
  total.source_entity_ids = [...new Set(results.flatMap(result => select(result).source_entity_ids))];
  return total;
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const FIRST_GST_YEAR = 2017;

type Frequency = 'MONTHLY' | 'QRMP';
type ReportingPeriod = { value: string; label: string; months: string[]; quarter: number };

// April–March month keys for an Indian financial year: 2026 -> 2026-04 … 2027-03.
function financialYearMonths(startYear: number): string[] {
  return Array.from({ length: 12 }, (_, i) => `${i < 9 ? startYear : startYear + 1}-${String((i + 3) % 12 + 1).padStart(2, '0')}`);
}

function monthName(key: string): string {
  return MONTH_NAMES[Number(key.slice(5, 7)) - 1];
}

// One entry per selectable period. A month is "October 2026"; a quarter is
// "Q3 — October to December 2026" and covers its three tax months.
function reportingPeriods(frequency: Frequency, startYear: number): ReportingPeriod[] {
  const months = financialYearMonths(startYear);
  if (frequency === 'QRMP') {
    return [1, 2, 3, 4].map(quarter => {
      const quarterMonths = months.slice((quarter - 1) * 3, quarter * 3);
      return { value: `Q${quarter}`, label: `Q${quarter} — ${monthName(quarterMonths[0])} to ${monthName(quarterMonths[2])} ${quarterMonths[2].slice(0, 4)}`, months: quarterMonths, quarter };
    });
  }
  return months.map((key, i) => ({ value: key, label: `${monthName(key)} ${key.slice(0, 4)}`, months: [key], quarter: Math.floor(i / 3) + 1 }));
}

// Keep the period that contains `month` when it is still on offer; otherwise
// fall back to the period containing today, then the first period (April / Q1).
function periodContaining(periods: ReportingPeriod[], month: string | undefined, todayMonth: string): ReportingPeriod {
  return periods.find(p => month && p.months.includes(month)) ?? periods.find(p => p.months.includes(todayMonth)) ?? periods[0];
}

export default function GstSummaryPage() {
  const active = useActiveBusiness();
  const navigate = useNavigate();
  const today = toDateString(new Date());
  const [businessId, setBusinessId] = useState('');
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [financialYear, setFinancialYear] = useState(financialYearForDate(today));
  const [frequency, setFrequency] = useState<Frequency>('MONTHLY');
  const [months, setMonths] = useState<string[]>([today.slice(0, 7)]);
  const [quarter, setQuarter] = useState(1);
  const [results, setResults] = useState<MonthlyGstCalculation[]>([]);
  const [quarterResult, setQuarterResult] = useState<MonthlyGstCalculation | null>(null);
  const [quarterBusy, setQuarterBusy] = useState(false);
  const [savedResult, setSavedResult] = useState<SavedCalculation | null>(null);
  const [currentKey, setCurrentKey] = useState('');
  const [tab, setTab] = useState<Tab>('Monthly Overview');
  const [operationBusy, setBusy] = useState(false);
  const [calculating, setCalculating] = useState(false);
  const [readyBusiness, setReadyBusiness] = useState('');
  const [revision, setRevision] = useState(0);
  const busy = operationBusy || calculating || quarterBusy;
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [stale, setStale] = useState(false);
  const [filter, setFilter] = useState<{ ids: string[]; label: string; allMonths?: boolean } | null>(null);
  const [metadata, setMetadata] = useState<SaveGstDocumentMetadataInput | null>(null);
  const [profile, setProfile] = useState<SaveGstProfileInput | null>(null);
  const [adjustmentTable, setAdjustmentTable] = useState('');
  const [supportingFile, setSupportingFile] = useState<File | null>(null);
  const [noteDirection, setNoteDirection] = useState<'OUTWARD' | 'INWARD'>('OUTWARD');
  const [noteLines, setNoteLines] = useState([1]);
  const [exportOpen, setExportOpen] = useState(false);
  const [caExporting, setCaExporting] = useState<'gstr1' | 'purchase' | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [openPeriods, setOpenPeriods] = useState<string[]>([]);
  const nextNoteLine = useRef(2);
  const profileSavedNotice = useRef(false);
  const request = useRef(0);
  const quarterRequest = useRef(0);
  const operationLock = useRef(false);
  const sourceHeading = useRef<HTMLHeadingElement>(null);
  const exportTrigger = useRef<HTMLButtonElement>(null);
  const exportMenu = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const business = workspace?.businesses.find(b => b.id === businessId);
  const current = savedResult ?? (quarterResult?.period.periodKey === currentKey ? quarterResult : results.find(r => r.period.periodKey === currentKey)) ?? results[0];
  const visibleResults = savedResult ? [savedResult] : results;
  const immutable = savedResult !== null;
  const writeBlocked = busy || stale || immutable || current?.period.periodType === 'QUARTER';
  const startYear = Number(financialYear.slice(0, 4));
  const periodOptions = reportingPeriods(frequency, startYear);
  const selectedPeriod = periodOptions.find(p => p.months.join() === [...months].sort().join());
  const currentFyStart = Number(financialYearForDate(today).slice(0, 4));
  const yearOptions: number[] = [];
  for (let y = Math.min(FIRST_GST_YEAR, startYear); y <= Math.max(currentFyStart + 1, startYear); y++) yearOptions.push(y);
  const previousYear = precedingFinancialYear(financialYear);
  const aato = workspace?.aato.find(a => a.financial_year === previousYear);
  const savedProfiles = (workspace?.profiles ?? []).filter(p => p.business_id === businessId);
  const profileIsSaved = Boolean(profile?.id);
  const persistedProfile = profile?.id ? savedProfiles.find(p => p.id === profile.id) : undefined;
  const persistedEditor = persistedProfile ? editable(persistedProfile) as Record<string, unknown> : null;
  const profileDirty = !!profile && (!persistedEditor || Object.entries(profile).some(([key, value]) => persistedEditor[key] !== value));
  const readinessProblems = workspace && readyBusiness === businessId
    ? [...months].sort().flatMap(m => gstProfileReadiness(savedProfiles, monthPeriod(businessId, business?.gstin ?? '', m, frequency)).problems) : [];
  const problemCodes = new Set(readinessProblems.map(p => p.code));
  const coveringProfile = workspace && months.length ? gstProfileReadiness(savedProfiles, monthPeriod(businessId, business?.gstin ?? '', [...months].sort()[0], frequency)).covering[0] : undefined;
  const frequencyMismatch = problemCodes.has('GST_PROFILE_FREQUENCY_MISMATCH');
  const calculationBlocked = !profileIsSaved || profileDirty || frequencyMismatch || readinessProblems.some(p => COVERAGE_CODES.includes(p.code));
  const noActiveProfile = problemCodes.has('GST_PROFILE_MISSING') || problemCodes.has('GST_PROFILE_INACTIVE');
  const readinessChecks: Array<{ label: string; codes: GstProfileIssueCode[]; needsProfile?: boolean; passed?: boolean }> = [
    { label: 'Saved profile exists', codes: ['GST_PROFILE_MISSING'], passed: savedProfiles.length > 0 && !problemCodes.has('GST_PROFILE_MISSING') },
    { label: 'Registration type is Regular', codes: ['GST_PROFILE_NOT_REGULAR'], needsProfile: true },
    { label: 'GST reporting is enabled', codes: ['GST_PROFILE_DISABLED'], needsProfile: true },
    { label: 'Profile is active', codes: ['GST_PROFILE_INACTIVE'], needsProfile: !problemCodes.has('GST_PROFILE_INACTIVE') },
    { label: 'GSTIN matches the selected business', codes: ['GST_PROFILE_GSTIN_MISMATCH'], needsProfile: true },
    { label: 'Filing frequency matches', codes: ['GST_PROFILE_FREQUENCY_MISMATCH'], needsProfile: true },
    { label: 'Effective dates cover all selected periods', codes: ['GST_PROFILE_EFFECTIVE_DATE_GAP'], needsProfile: true },
    { label: 'Registration dates cover all selected periods', codes: ['GST_REGISTRATION_DATE_GAP'], needsProfile: true },
    { label: 'No overlapping active profile exists', codes: ['GST_PROFILE_MULTIPLE'], needsProfile: true },
    { label: 'Preceding-FY AATO is confirmed', codes: [], passed: Boolean(aato?.confirmed_at) },
  ];
  const aatoHelp = {
    message: `Aggregate Annual Turnover (AATO) for FY ${previousYear} is not entered. Reports assume it was ₹5 crore or less, so HSN codes need at least 4 digits. This does not block reports.`,
    correction: `If AATO for FY ${previousYear} (all GSTINs on the same PAN, not only BusinessVault sales) was above ₹5 crore, enter it and click Save AATO so 6-digit HSN codes are checked.`,
  };
  const uniqueProblems = [...new Map(readinessProblems.map(p => [`${p.code}:${p.field}`, p])).values()];

  // Open the profile panel and move focus to the field that needs fixing.
  function focusProfileField(id: string) {
    setProfileOpen(true);
    setTimeout(() => { const element = document.getElementById(id); element?.scrollIntoView?.({ block: 'center' }); element?.focus(); }, 0);
  }
  // Load the profile that covers the period into the editor (keeping edits to it) before fixing a field.
  function editCovering(values: Partial<SaveGstProfileInput> = {}) {
    const row = coveringProfile ?? savedProfiles.find(p => p.active) ?? savedProfiles[0];
    if (row) setProfile({ ...(profile?.id === row.id ? profile : editable(row)), ...values });
  }
  // One concrete action per problem, so every "Not met" item says what to click.
  function readinessFix(code: GstProfileIssueCode | 'AATO', field: string | null): { label: string; action: () => void } | null {
    const go = (label: string, id: string, values?: Partial<SaveGstProfileInput>) => ({ label, action: () => { editCovering(values); focusProfileField(id); log.info('gst-reports', 'readiness fix opened', { businessId, code, field }); } });
    switch (code) {
      case 'GST_PROFILE_MISSING': return !profileIsSaved && profile
        ? { label: 'Save GST profile', action: () => saveProfileAndRecalculate(profile, 'checklist save') }
        : { label: 'Create GST profile', action: () => { setProfile(suggestedProfile(businessId, business, financialYear, frequency)); focusProfileField('gst-profile-registration_type'); } };
      case 'GST_PROFILE_INACTIVE': {
        const row = savedProfiles.filter(p => !p.active).sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0];
        return row ? { label: 'Reactivate profile', action: () => { setProfile({ ...editable(row), active: 1 }); focusProfileField('gst-profile-save'); } } : null;
      }
      case 'GST_PROFILE_NOT_REGULAR': return go('Change registration type', 'gst-profile-registration_type');
      case 'GST_PROFILE_DISABLED': return go('Turn on GST reporting', 'gst-profile-save', { gst_reporting_enabled: 1 });
      case 'GST_PROFILE_GSTIN_MISMATCH': return { label: 'Open business settings', action: () => void run(async () => { await setCurrentBusinessId(businessId); navigate('/settings'); }) };
      case 'GST_PROFILE_FREQUENCY_MISMATCH': return coveringProfile ? { label: `Restore ${coveringProfile.filing_frequency}`, action: () => changeFrequency(coveringProfile.filing_frequency) } : null;
      case 'GST_PROFILE_EFFECTIVE_DATE_GAP':
      case 'GST_REGISTRATION_DATE_GAP': {
        const labels: Record<string, string> = { effective_from: 'Effective from', effective_to: 'Effective to', registration_start_date: 'Registration start', registration_end_date: 'Registration end' };
        return field && labels[field] ? go(`Edit ${labels[field]}`, `gst-profile-${field}`) : null;
      }
      case 'GST_PROFILE_MULTIPLE': return { label: 'Review saved profiles', action: () => focusProfileField('gst-profile-list') };
      case 'AATO': return { label: 'Enter AATO', action: () => focusProfileField('gst-aato-input') };
    }
    return null;
  }
  function fixButton(code: GstProfileIssueCode | 'AATO', field: string | null) {
    const fix = readinessFix(code, field);
    return fix && <button type="button" className="gst-fix-button" disabled={busy || immutable} onClick={fix.action}>{fix.label}</button>;
  }
  const evidenceResults = !immutable && current?.period.periodType === 'QUARTER' ? [current] : visibleResults;
  const allDocuments = evidenceResults.flatMap(r => [...r.outwardDocuments, ...r.inwardDocuments]);
  const documents = current ? [...current.outwardDocuments, ...current.inwardDocuments] : [];
  const normalWorking = immutable || !profile || profile.registration_type === 'REGULAR';
  const adjustmentFields = current?.gstr3bSections.fields.filter(f => ['taxable_paise', 'igst_paise', 'cgst_paise', 'sgst_paise', 'cess_paise'].includes(f.measure)) ?? [];
  const adjustmentTables = [...new Set(adjustmentFields.map(f => f.table_code))];
  const selectedAdjustmentTable = adjustmentTables.includes(adjustmentTable) ? adjustmentTable : adjustmentTables[0] ?? '';
  const adjustmentHeads = [...new Set(adjustmentFields.filter(f => f.table_code === selectedAdjustmentTable).map(f => f.measure.slice(0, -6).toUpperCase()))];
  const blockingIssueCount = current?.issues.filter(issue => issue.severity === 'BLOCKING_ERROR').length ?? 0;
  const issueCount = current?.issues.length ?? 0;
  const selectedMonthsAnalysis = visibleResults.length > 1 ? {
    outwardNet: sumSummary(visibleResults, result => result.totals.outwardNet),
    outputLiability: sumAmounts(visibleResults, result => result.totals.outputLiability),
    inwardNet: sumSummary(visibleResults, result => result.totals.inwardNet),
    booksItc: sumAmounts(visibleResults, result => result.totals.booksItc.NET_APPROVED),
    indicativeLiability: sumAmounts(visibleResults, result => result.totals.indicativeWorkingBalance),
    issueCount: visibleResults.reduce((sum, result) => sum + result.issues.length, 0),
    blockingIssueCount: visibleResults.reduce((sum, result) => sum + result.issues.filter(issue => issue.severity === 'BLOCKING_ERROR').length, 0),
  } : null;
  const reportStatus = immutable ? savedResult?.savedStatus === 'FINALIZED_WORKING' ? 'Finalized' : 'Reviewed' : calculating ? 'Calculating' : !current ? 'Not calculated' : blockingIssueCount ? `Incomplete · ${blockingIssueCount} ${blockingIssueCount === 1 ? 'issue' : 'issues'}` : current.status === 'READY_FOR_CA_REVIEW' ? 'Ready for review' : 'Reconciliation pending';

  useEffect(() => { setSupportingFile(null); }, [current?.period.periodKey, current?.sourceDataHash]);

  useEffect(() => {
    if (!exportOpen) return;
    function closeOnOutside(event: MouseEvent) {
      if (!exportMenu.current?.contains(event.target as Node) && !exportTrigger.current?.contains(event.target as Node)) setExportOpen(false);
    }
    document.addEventListener('mousedown', closeOnOutside);
    return () => document.removeEventListener('mousedown', closeOnOutside);
  }, [exportOpen]);

  useEffect(() => { if (active.businessId) setBusinessId(active.businessId); }, [active.businessId]);
  useEffect(() => {
    if (!businessId) return;
    let alive = true;
    setReadyBusiness(''); setWorkspace(null); setProfile(null); setError(''); setBusy(true);
    gstMonthlyReportService.loadWorkspace(businessId).then((w: Workspace) => {
      if (!alive) return;
      setWorkspace(w);
      const b = w.businesses.find(row => row.id === businessId);
      const p = w.profiles.filter(row => row.active && row.business_id === businessId).sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0];
      const loadedFrequency: Frequency = p?.filing_frequency ?? 'MONTHLY';
      setFrequency(loadedFrequency);
      const aligned = periodContaining(reportingPeriods(loadedFrequency, Number(financialYear.slice(0, 4))), months[0], today.slice(0, 7));
      if (aligned.months.join() !== months.join()) { setMonths(aligned.months); setQuarter(aligned.quarter); }
      log.info('gst-reports', 'reporting period aligned to profile', { businessId, frequency: loadedFrequency, period: aligned.value });
      setProfile(p ? editable(p) : suggestedProfile(businessId, b, financialYear, loadedFrequency));
      // An unconfigured business opens the editor so the suggested values are visible before saving.
      setProfileOpen(!p);
      log.info('gst-reports', 'GST profile loaded', { businessId, saved: Boolean(p), profileId: p?.id ?? null, profileCount: w.profiles.length });
      setReadyBusiness(businessId);
    }).catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; request.current++; };
    // FY selection does not reload or replace an unsaved profile editor.
  }, [businessId]);

  // Every period change clears the previous figures (invalidate(true)) and
  // the calculation effects rerun for the new months, so stale numbers are
  // never shown under a new period.
  function selectPeriod(period: ReportingPeriod, reason: string) {
    invalidate(true);
    setMonths(period.months); setQuarter(period.quarter);
    log.info('gst-reports', 'reporting period selected', { businessId, reason, period: period.value, months: period.months });
  }

  function changeFinancialYear(year: number) {
    if (!Number.isInteger(year) || year < 1900 || year > 9998) return;
    invalidate(true);
    setFinancialYear(`${year}-${String(year + 1).slice(-2)}`);
    selectPeriod(periodContaining(reportingPeriods(frequency, year), months[0], today.slice(0, 7)), 'financial year changed');
  }

  function changeFrequency(next: Frequency) {
    invalidate(true);
    setFrequency(next);
    // An unsaved draft follows the selector; a saved profile only changes on an explicit save.
    setProfile(current => current && !current.id ? { ...current, filing_frequency: next } : current);
    log.info('gst-reports', 'filing frequency changed', { businessId, next, savedFrequency: coveringProfile?.filing_frequency ?? null });
    selectPeriod(periodContaining(reportingPeriods(next, startYear), [...months].sort()[0], today.slice(0, 7)), 'filing frequency changed');
  }

  function invalidate(clear = false) {
    request.current++;
    quarterRequest.current++; setQuarterResult(null); setQuarterBusy(false);
    setStale(true); setMetadata(null); setFilter(null);
    if (clear) { setResults([]); setSavedResult(null); setCurrentKey(''); }
  }

  async function run(action: () => Promise<unknown>, saved = false) {
    if (operationLock.current) return;
    operationLock.current = true;
    const token = request.current;
    setBusy(true); setError(''); setMessage('');
    try {
      await action();
      if (saved && token === request.current) {
        const loaded = await gstMonthlyReportService.loadWorkspace(businessId);
        if (token !== request.current) return;
        invalidate(); setWorkspace(loaded);
        setRevision(value => value + 1);
      }
    } catch (e) { if (token === request.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { operationLock.current = false; setBusy(false); }
  }

  // Save, reload the persisted workspace, swap the editor to the stored row
  // (with its ID and version), then recalculate from the saved values.
  function saveProfileAndRecalculate(next: SaveGstProfileInput, reason: string) {
    if (operationBusy || immutable) return;
    void run(async () => {
      log.info('gst-reports', 'saving GST profile', { businessId, reason, profileId: next.id ?? null, frequency: next.filing_frequency, active: next.active });
      const saved: Awaited<ReturnType<GstMonthlyReportService['saveProfile']>> = await gstMonthlyReportService.saveProfile(next);
      const loaded: Workspace = await gstMonthlyReportService.loadWorkspace(businessId);
      const persisted = loaded.profiles.find(row => row.id === saved.id) ?? saved;
      invalidate(); setWorkspace(loaded); setProfile(editable(persisted));
      profileSavedNotice.current = true;
      setRevision(value => value + 1);
      log.info('gst-reports', 'GST profile saved; recalculating', { businessId, profileId: persisted.id, version: persisted.entity_version });
    });
  }

  useEffect(() => {
    const token = ++request.current;
    if (!businessId || readyBusiness !== businessId || !months.length) { setCalculating(false); return; }
    if (calculationBlocked) {
      setCalculating(false);
      if (profileSavedNotice.current) { profileSavedNotice.current = false; setMessage('GST profile saved. Reports were not recalculated because the profile is not ready.'); }
      log.info('gst-reports', 'calculation skipped: GST profile not ready', { businessId, saved: profileIsSaved, dirty: profileDirty, frequencyMismatch, codes: [...problemCodes] });
      return;
    }
    setCalculating(true); setError(''); setMessage('');
    gstMonthlyReportService.calculateMonths(businessId, [...months].sort(), frequency).then(calculated => {
      if (token !== request.current) return;
      setResults(calculated); setCurrentKey(key => calculated.some(r => r.period.periodKey === key) ? key : calculated[0]?.period.periodKey ?? '');
      setFilter(null); setMetadata(null); setStale(false);
      setMessage(profileSavedNotice.current ? 'GST profile saved. Reports recalculated.' : 'Calculated independent monthly workings. No return has been filed.');
      profileSavedNotice.current = false;
    }).catch((e: unknown) => {
      if (token === request.current) setError(e instanceof Error ? e.message : String(e));
    }).finally(() => { if (token === request.current) setCalculating(false); });
    return () => { if (token === request.current) request.current++; };
  }, [businessId, readyBusiness, months, frequency, revision, calculationBlocked]);

  useEffect(() => {
    const token = ++quarterRequest.current;
    setQuarterResult(null);
    if (!businessId || readyBusiness !== businessId || frequency !== 'QRMP' || calculationBlocked) { setQuarterBusy(false); return; }
    setQuarterBusy(true);
    gstMonthlyReportService.calculateQuarter(businessId, financialYear, quarter).then(result => {
      if (token === quarterRequest.current) setQuarterResult(result);
    }).catch((e: unknown) => {
      if (token === quarterRequest.current) setError(e instanceof Error ? e.message : String(e));
    }).finally(() => { if (token === quarterRequest.current) setQuarterBusy(false); });
    return () => { if (token === quarterRequest.current) quarterRequest.current++; };
  }, [businessId, readyBusiness, financialYear, frequency, quarter, revision, months, calculationBlocked]);

  function drill(ids: string[], label: string, result = current) {
    if (result) setCurrentKey(result.period.periodKey);
    setFilter({ ids: [...new Set(ids)], label }); setTab('Source Transactions');
    setTimeout(() => sourceHeading.current?.focus(), 0);
  }
  function drillSelectedMonths(ids: string[], label: string) {
    setFilter({ ids: [...new Set(ids)], label, allMonths: true }); setTab('Source Transactions');
    setTimeout(() => sourceHeading.current?.focus(), 0);
  }
  function metric(value: number | null, ids: string[], label: string, result = current, monetary = true) {
    const display = value === null ? 'Not available' : !Number.isFinite(value) || monetary && !Number.isSafeInteger(value) ? 'Invalid source amount' : monetary ? money(value) : value;
    return <button type="button" className={value === 0 ? zeroButton : linkButton} aria-label={`${label}: ${display}. Show contributing sources`} onClick={() => drill(ids, label, result)}>{display}</button>;
  }
  function amountCells(row: GstAmounts, ids: string[], label: string, result = current) {
    return amounts.map(([key, name]) => metric(row[key], ids, `${label} ${name}`, result));
  }
  function manifestRows<T>(type: string): T[] {
    return [...new Map(evidenceResults.flatMap(r => r.sourceManifest.filter(m => m.entity_type === type).map(m => [m.entity_id, m.content as T] as const))).values()];
  }
  function editMetadata(doc: Pick<NormalizedGstDocument, 'source_entity_type' | 'source_entity_id'> & { effect_sign?: number }) {
    const old = manifestRows<SaveGstDocumentMetadataInput & { id: string; created_at: string; updated_at: string; entity_version: number }>('GST_DOCUMENT_METADATA').find(m => m.source_entity_type === doc.source_entity_type && m.source_entity_id === doc.source_entity_id);
    setMetadata(old ? editable(old) : {
      business_id: businessId, source_entity_type: doc.source_entity_type, source_entity_id: doc.source_entity_id,
      document_type: doc.effect_sign === -1 ? 'CREDIT_NOTE' : 'TAX_INVOICE', supply_category: null, recipient_category: null,
      place_of_supply_state_code: null, reverse_charge: null, ecommerce_operator_gstin: null, ecommerce_reporting_type: null,
      section_9_5_role: null, section_52_tcs: null, shipping_bill_number: null, shipping_bill_date: null, port_code: null,
      original_document_number: null, original_document_date: null, original_return_period: null,
      reporting_period_override: null, original_source_entity_type: null, original_source_entity_id: null,
      previously_reported_values_json: null, amendment_kind: null, tax_on_advance_applicable: null, classification_source: 'USER_CAPTURED',
    });
  }
  function sourceLink(type: string, id: string, label: string): ReactNode {
    const route = type === 'INVOICE' ? '/invoices/' : type === 'SALES_RETURN' ? '/returns/' : ['PURCHASE', 'PURCHASE_RETURN', 'ITC_SOURCE_PURCHASE'].includes(type) ? '/purchases/' : null;
    return route ? <Link className={linkButton} to={`${route}${encodeURIComponent(id)}`} onClick={event => {
      event.preventDefault();
      void run(async () => { await setCurrentBusinessId(businessId); navigate(`${route}${encodeURIComponent(id)}`); });
    }}>{label}</Link> : <span>{label}</span>;
  }
  function submit(event: FormEvent<HTMLFormElement>, action: (data: FormData) => Promise<unknown>) {
    event.preventDefault(); const data = new FormData(event.currentTarget);
    if (writeBlocked) { setError('This working is read-only or updating. Select a current live month before making changes.'); return; }
    void run(() => action(data), true);
  }
  const ledger = [...new Map([
    ...(immutable ? [] : workspace?.itcEntries ?? []).filter(l => l.business_id === businessId),
    ...manifestRows<GstMonthlySources['itcEntries'][number]>('GST_ITC_LEDGER'),
  ].map(l => [l.id, l])).values()];
  const historicalPurchases = [...new Map([
    ...(immutable ? [] : workspace?.itcSourcePurchases ?? []),
    ...(immutable ? [] : workspace?.reviewPurchases ?? []).filter((p): p is GstMonthlySources['purchases'][number] => !!p),
    ...manifestRows<{ header: GstMonthlySources['purchases'][number] }>('ITC_SOURCE_PURCHASE').map(p => p.header),
  ].filter(p => p.business_id === businessId).map(p => [p.id, p])).values()];
  const purchaseSources = new Map<string, ItcSource>();
  for (const p of historicalPurchases) purchaseSources.set(p.id, {
    source_entity_type: p.reverses_purchase_id ? 'PURCHASE_RETURN' : 'PURCHASE',
    source_entity_id: p.id, document_number: p.bill_number, document_date: p.bill_date,
    igst_paise: p.igst_paise, cgst_paise: p.cgst_paise, sgst_paise: p.sgst_paise, cess_paise: p.cess_paise,
  });
  for (const d of allDocuments.filter(d => d.source_entity_type.startsWith('PURCHASE'))) purchaseSources.set(d.source_entity_id, d);
  const historicalReferences = historicalPurchases.filter(p => !allDocuments.some(d => d.source_entity_id === p.id));
  const field = (label: string, name: string, value = '', type = 'text', required = false) => <label className="text-sm">{label}<input className={control} name={name} defaultValue={value} type={type} required={required} /></label>;

  function changeTab(next: Tab) { setTab(next); }
  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    tabRefs.current[next]?.focus();
    changeTab(tabs[next]);
  }
  function exportWorking(format: 'Excel' | 'Csv' | 'Pdf' | 'Json', scope: 'current' | 'all' | 'saved') {
    setExportOpen(false);
    exportTrigger.current?.focus();
    void run(async () => {
      const chosen = scope === 'all' ? results : current ? [current] : [];
      await ({ Excel: downloadMonthlyGstExcel, Csv: downloadMonthlyGstCsv, Pdf: downloadMonthlyGstPdf, Json: downloadMonthlyGstJson }[format])(chosen);
      setMessage('Exported books-based working; review status unchanged.');
    });
  }
  function exportCaWorkbook(kind: 'gstr1' | 'purchase') {
    if (!visibleResults.length || caExporting) return;
    setExportOpen(false);
    setCaExporting(kind); setError('');
    void (kind === 'gstr1' ? downloadGstr1CaWorkbook(visibleResults) : downloadPurchaseCaWorkbook(visibleResults))
      .catch(error => setError(error instanceof Error ? error.message : String(error)))
      .finally(() => setCaExporting(null));
  }

  return <main className="gst-reports-page" aria-busy={busy}>
    <header className="gst-page-header">
      <div><div className="gst-title-line"><h1>GST Reports</h1><span className={`gst-status ${blockingIssueCount ? 'gst-status-warning' : ''}`}>{reportStatus}</span></div><p>Books-based GST workpapers for taxpayer and CA review. Not proof of filing.</p></div>
      <div className="gst-header-actions">
        <button type="button" className="gst-button gst-button-primary" disabled={busy || !months.length || readyBusiness !== businessId || calculationBlocked} onClick={() => { invalidate(); setRevision(value => value + 1); }}><Calculator size={16} />{calculating ? 'Calculating…' : 'Calculate reports'}<span className="gst-sr-only"> Refresh live working</span></button>
        <button type="button" className="gst-button gst-button-secondary" disabled={busy || stale || immutable || current?.status !== 'READY_FOR_CA_REVIEW'} onClick={() => { if (current && window.confirm(`Save ${current.period.periodKey} as REVIEWED? This snapshot is immutable and cannot be edited or undone. Later recalculation creates a new run. This is not filing.`)) void run(async () => { await gstMonthlyReportService.saveReport(current, 'REVIEWED'); setWorkspace(await gstMonthlyReportService.loadWorkspace(businessId)); setMessage('Saved REVIEWED snapshot. No return has been filed.'); }); }}><Save size={16} />Save snapshot</button>
        <button type="button" className="gst-button gst-button-secondary" disabled={!visibleResults.length || busy || stale || caExporting !== null} onClick={() => exportCaWorkbook('gstr1')}><FileSpreadsheet size={16} />{caExporting === 'gstr1' ? 'Generating GSTR-1…' : 'Download GSTR-1 Excel'}</button>
        <button type="button" className="gst-button gst-button-secondary" disabled={!visibleResults.length || busy || stale || caExporting !== null} onClick={() => exportCaWorkbook('purchase')}><FileSpreadsheet size={16} />{caExporting === 'purchase' ? 'Generating GSTR-2…' : 'Download GSTR-2 Excel'}</button>
        <div className="gst-export-wrap"><button ref={exportTrigger} type="button" className="gst-button gst-button-secondary" disabled={!visibleResults.length || busy || stale || caExporting !== null} aria-haspopup="menu" aria-expanded={exportOpen} onClick={() => setExportOpen(open => !open)}><Download size={16} />Export <ChevronDown size={15} /></button>
          {exportOpen && <div ref={exportMenu} className="gst-export-menu" role="menu" aria-label="Export GST reports" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setExportOpen(false); exportTrigger.current?.focus(); } }}>
            <p>Excel</p><button role="menuitem" onClick={() => exportWorking('Excel', immutable ? 'saved' : 'all')}>Download Complete GST Working</button>
            <p>CSV</p><button role="menuitem" onClick={() => exportWorking('Csv', immutable ? 'saved' : 'all')}>Selected months registers</button><button role="menuitem" onClick={() => exportWorking('Csv', immutable ? 'saved' : 'current')}>Current month registers</button>
            <p>PDF</p><button role="menuitem" onClick={() => exportWorking('Pdf', immutable ? 'saved' : 'current')}>Current month CA summary</button><button role="menuitem" onClick={() => exportWorking('Pdf', immutable ? 'saved' : 'all')}>Selected months summary</button>
            <p>Internal records</p><button role="menuitem" onClick={() => exportWorking('Json', immutable ? 'saved' : 'all')}>Selected months working JSON</button><button role="menuitem" onClick={() => exportWorking('Json', immutable ? 'saved' : 'current')}>Current month working JSON</button>
          </div>}
        </div>
      </div>
    </header>
    <div role="alert" className="gst-alert">{error || active.error?.message}</div>
    <div role="status" aria-live="polite" className="gst-live">{calculating ? 'Calculating GST reports…' : message}</div>
    {!active.loading && !active.businessId && <p>Select or create a business before preparing GST reports.</p>}
    {savedResult && <section role="status" className="border border-indigo-700 rounded p-3"><h2 className="font-semibold">Read-only saved snapshot: {savedResult.savedStatus ?? 'Saved working'} / {savedResult.period.periodKey}</h2><p>Run {savedResult.savedReportRunId}. Original source hash: {savedResult.sourceDataHash}. Viewing and exporting this snapshot does not replace the live working.</p><button type="button" className={button} onClick={() => { setSavedResult(null); setMetadata(null); setFilter(null); }}>Return to live working</button></section>}
    <section className="gst-surface gst-selection"><div className="gst-section-heading"><div><FileSpreadsheet size={20} /><div><h2>Report filters</h2><p>Select business, GSTIN, financial year and reporting period to generate GST reports.</p></div></div></div>
    <fieldset disabled={operationBusy || active.loading || immutable}>
      <div className="gst-selection-grid">
        <label>Business<select className={control} value={businessId} onChange={e => { invalidate(true); setBusinessId(e.target.value); }}>{workspace?.businesses.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
        <label>GSTIN<span className="gst-readonly" aria-label="GSTIN read only">{business?.gstin || 'Not recorded'} <small>{business?.gstin ? isValidGstin(business.gstin) ? 'Valid GSTIN' : 'Invalid GSTIN' : 'GSTIN not recorded'}</small></span></label>
        <label>Financial year<select className={control} value={startYear} onChange={e => changeFinancialYear(Number(e.target.value))}>{yearOptions.map(y => <option key={y} value={y}>{y}–{String(y + 1).slice(-2)}</option>)}</select></label>
        <label>Filing frequency<select className={control} value={frequency} onChange={e => changeFrequency(e.target.value as Frequency)}><option value="MONTHLY">Monthly</option><option value="QRMP">Quarterly (QRMP)</option></select></label>
      </div>
      <div className="gst-period-row">
        <label>Reporting period<span className="gst-period-control"><Calendar size={16} aria-hidden="true" /><select className={control} value={selectedPeriod?.value ?? ''} onChange={e => { const next = periodOptions.find(p => p.value === e.target.value); if (next) selectPeriod(next, 'reporting period changed'); }}>{!selectedPeriod && <option value="" disabled>Select a period</option>}{periodOptions.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}</select></span></label>
        {selectedPeriod && <div className="gst-period-note"><Info size={16} aria-hidden="true" /><div><strong>{selectedPeriod.label} selected</strong><span>All reports and calculations will use this period.</span></div></div>}
      </div>
    </fieldset></section>

    {readyBusiness === businessId && calculationBlocked && !immutable && <section className="gst-profile-gate" aria-label="GST profile not ready">
      <AlertTriangle size={18} aria-hidden="true" />
      <div>
        {frequencyMismatch && <strong>Profile frequency mismatch</strong>}
        <p>Save a valid GST profile before calculating GST reports.</p>
        {profileIsSaved && !profileDirty && uniqueProblems.length > 0 && <ul className="gst-fix-list">{uniqueProblems.map(p => <li key={`${p.code}:${p.field}`}><span>{p.message}</span> <span>{p.correction}</span> {fixButton(p.code, p.field)}</li>)}</ul>}
        {!profileIsSaved && <p>{savedProfiles.length ? 'The editor holds a new profile that has not been saved.' : 'GST profile not configured. The editor shows unsaved suggested values.'}</p>}
        {profileIsSaved && profileDirty && <p>The GST profile editor has unsaved changes.</p>}
      </div>
      <div className="gst-profile-gate-actions">
        {!profileIsSaved && profile && <button type="button" className="gst-button gst-button-primary" disabled={busy} onClick={() => saveProfileAndRecalculate(profile, 'save suggested profile')}><Save size={16} />Save GST profile</button>}
        {frequencyMismatch && coveringProfile && <>
          <button type="button" className="gst-button gst-button-primary" disabled={busy} onClick={() => saveProfileAndRecalculate({ ...(profile?.id === coveringProfile.id ? profile : editable(coveringProfile)), filing_frequency: frequency }, 'update profile frequency')}>Update and save profile</button>
          <button type="button" className="gst-button gst-button-secondary" disabled={busy} onClick={() => changeFrequency(coveringProfile.filing_frequency)}>Restore saved frequency</button>
        </>}
        {profileIsSaved && !frequencyMismatch && !profileOpen && <button type="button" className="gst-button gst-button-secondary" onClick={() => setProfileOpen(true)}>Review GST profile</button>}
      </div>
    </section>}

    {profile && <section className="gst-profile-summary"><button type="button" aria-expanded={profileOpen} aria-controls="gst-profile-details" onClick={() => setProfileOpen(open => !open)}><span><ShieldCheck size={18} /> <strong>GST profile summary</strong><span className="gst-sr-only">GST profile and preceding FY AATO</span><em>{coveringProfile ? `${coveringProfile.registration_type} · ${coveringProfile.filing_frequency}` : savedProfiles.length ? 'No active profile for this period' : 'GST profile not configured'} · {aato ? 'AATO confirmed' : 'AATO pending'}</em></span><ChevronDown size={18} /></button>
      {profileOpen && <div id="gst-profile-details" className="gst-profile-details">
      <ul className="gst-readiness" aria-label="GST profile readiness">{readinessChecks.map(check => {
        const problem = readinessProblems.find(p => check.codes.includes(p.code));
        const isAato = check.label.startsWith('Preceding-FY AATO');
        // Missing AATO is a warning (4-digit HSN assumed), not a blocking failure.
        const state = check.passed !== undefined ? check.passed ? 'pass' : isAato ? 'warn' : 'fail' : check.needsProfile && noActiveProfile ? 'unknown' : problem ? 'fail' : 'pass';
        const Icon = state === 'pass' ? CheckCircle2 : state === 'fail' ? XCircle : state === 'warn' ? AlertTriangle : MinusCircle;
        const help = isAato ? aatoHelp : problem ?? (check.codes[0] === 'GST_PROFILE_MISSING' ? readinessProblems.find(p => p.code === 'GST_PROFILE_MISSING') : undefined);
        return <li key={check.label} className={`gst-readiness-${state}`}><Icon size={16} aria-hidden="true" /><span>{check.label}</span><strong>{state === 'pass' ? 'Passed' : state === 'fail' ? 'Not met' : state === 'warn' ? 'Warning' : 'Not checked'}</strong>
          {(state === 'fail' || state === 'warn') && help && <small><span>{help.message}</span> <span>{state === 'warn' ? 'What to do' : 'How to fix'}: {help.correction}</span> {fixButton(isAato ? 'AATO' : problem?.code ?? 'GST_PROFILE_MISSING', problem?.field ?? null)}</small>}
          {state === 'unknown' && <small>Checked after a saved, active profile covers the selected period.</small>}</li>;
      })}</ul>
      <div className="gst-profile-list">
        <h3 id="gst-profile-list" tabIndex={-1}>Saved GST profiles</h3>
        {savedProfiles.length ? <table><thead><tr><th>Effective</th><th>Registration</th><th>Frequency</th><th>State</th><th>GST reporting</th><th>GSTIN</th><th><span className="gst-sr-only">Actions</span></th></tr></thead>
          <tbody>{[...savedProfiles].sort((a, b) => a.effective_from.localeCompare(b.effective_from)).map(row => <tr key={row.id}>
            <td>{row.effective_from} to {row.effective_to ? `${row.effective_to} (exclusive)` : 'ongoing'}</td><td>{row.registration_type}</td><td>{row.filing_frequency}</td>
            <td>{row.active ? 'Active' : 'Inactive'}</td><td>{row.gst_reporting_enabled ? 'Enabled' : 'Disabled'}</td><td>{row.gstin || 'Not recorded'}</td>
            <td><button type="button" className={button} disabled={busy || immutable} aria-label={`Edit GST profile from ${row.effective_from}`} onClick={() => { setProfile(editable(row)); log.info('gst-reports', 'editing GST profile', { businessId, profileId: row.id }); }}>Edit</button>
              {/* Deactivation keeps the row: saved report runs reference historical profiles, so profiles are never deleted. */}
              {row.active === 1 && <button type="button" className={button} disabled={busy || immutable} aria-label={`Deactivate GST profile from ${row.effective_from}`} onClick={() => {
                if (window.confirm('Deactivate this GST profile? It stays in history for saved reports, but its periods are blocked until another active profile covers them.')) saveProfileAndRecalculate({ ...editable(row), active: 0 }, 'deactivate profile');
              }}>Deactivate</button>}</td>
          </tr>)}</tbody></table> : <p>No saved GST profiles yet.</p>}
        {savedProfiles.length > 0 && <button type="button" className={button} disabled={busy || immutable} onClick={() => setProfile(suggestedProfile(businessId, business, financialYear, frequency))}>New profile</button>}
      </div>
      <form className="mt-3" onSubmit={e => { e.preventDefault(); saveProfileAndRecalculate(profile, 'save profile form'); }}><fieldset disabled={busy || immutable} className="grid sm:grid-cols-3 gap-3"><legend>Registration profile {profileIsSaved ? profileDirty ? '— unsaved changes' : '— saved' : <span className="gst-unsaved-badge">Unsaved suggested values</span>}</legend>
        <label>Registration type<select id="gst-profile-registration_type" className={control} value={profile.registration_type} onChange={e => setProfile({ ...profile, registration_type: e.target.value as typeof profile.registration_type })}>{['REGULAR', 'COMPOSITION', 'UNREGISTERED', 'OTHER'].map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Profile filing frequency<select id="gst-profile-filing_frequency" className={control} value={profile.filing_frequency} onChange={e => setProfile({ ...profile, filing_frequency: e.target.value as Frequency })}><option value="MONTHLY">Monthly</option><option value="QRMP">Quarterly (QRMP)</option></select></label>
        <label>Effective from<input id="gst-profile-effective_from" className={control} type="date" required value={profile.effective_from} onChange={e => setProfile({ ...profile, effective_from: e.target.value })} /></label>
        <label>Effective to (exclusive)<input id="gst-profile-effective_to" className={control} type="date" value={profile.effective_to ?? ''} onChange={e => setProfile({ ...profile, effective_to: e.target.value || null })} /></label>
        <label>Registration start<input id="gst-profile-registration_start_date" className={control} type="date" value={profile.registration_start_date ?? ''} onChange={e => setProfile({ ...profile, registration_start_date: e.target.value || null })} /></label>
        <label>Registration end (inclusive)<input id="gst-profile-registration_end_date" className={control} type="date" value={profile.registration_end_date ?? ''} onChange={e => setProfile({ ...profile, registration_end_date: e.target.value || null })} /></label>
        <label><input id="gst-profile-gst_reporting_enabled" type="checkbox" checked={profile.gst_reporting_enabled === 1} onChange={e => setProfile({ ...profile, gst_reporting_enabled: e.target.checked ? 1 : 0 })} /> Enable GST reporting</label>
        <label><input id="gst-profile-active" type="checkbox" checked={profile.active === 1} onChange={e => setProfile({ ...profile, active: e.target.checked ? 1 : 0 })} /> Active profile</label>
        <button id="gst-profile-save" className={button}>Save profile</button>
      </fieldset></form>
      <p className="text-sm my-3">Composition and unregistered registrations do not support normal GSTR-1 / Draft GSTR-3B workings. Enter complete taxpayer AATO, not merely turnover recorded in BusinessVault.</p>
      <form key={`${businessId}-${previousYear}-${aato?.entity_version}`} onSubmit={e => submit(e, data => gstMonthlyReportService.setAato({
        ...(aato ? editable(aato) : {}), business_id: businessId, financial_year: previousYear,
        aato_paise: rupeesToPaise(data.get('aato'), 'AATO'), source: 'USER_CONFIRMED', confirmed_at: new Date().toISOString(),
        notes: String(data.get('notes') ?? ''), ...(aato ? { id: aato.id, expectedVersion: aato.entity_version } : {}),
      }))}><fieldset disabled={busy || immutable} className="grid sm:grid-cols-3 gap-3"><legend>AATO for preceding financial year {previousYear}</legend>
        <label className="text-sm">Aggregate Annual Turnover for FY {previousYear} (₹)<input id="gst-aato-input" className={control} name="aato" defaultValue={paiseToRupees(aato?.aato_paise ?? undefined)} required /></label>
        {field('AATO notes', 'notes', aato?.notes ?? '')}<button className={button}>Save AATO</button>
      </fieldset></form>
    </div>}</section>}

    {stale && !immutable && results.length > 0 && <p role="status" className="border border-amber-600 p-3">Source data changed. Recalculate before exporting or saving this working.</p>}
    <nav className="gst-tabs" aria-label="GST report views" role="tablist">{tabs.map((t, index) => <button type="button" key={t} aria-label={t} id={`gst-tab-${index}`} ref={element => { tabRefs.current[index] = element; }} role="tab" tabIndex={tab === t ? 0 : -1} aria-selected={tab === t} aria-controls={`gst-panel-${index}`} className={tab === t ? 'active' : ''} onKeyDown={event => onTabKeyDown(event, index)} onClick={() => changeTab(t)}>{tabLabels[t]}{t === 'Validation Issues' && issueCount > 0 && <span>{issueCount}</span>}</button>)}</nav>
    {visibleResults.length > 0 && <>
      <label className="block max-w-xs">Current tax month<select className={control} disabled={immutable || operationBusy} value={current?.period.periodKey ?? ''} onChange={e => { setCurrentKey(e.target.value); setMetadata(null); setFilter(null); }}>{visibleResults.map(r => <option key={r.period.periodKey}>{r.period.periodKey}</option>)}{!immutable && quarterResult && <option value={quarterResult.period.periodKey}>{quarterResult.period.periodKey} (separate quarter working)</option>}</select></label>
      <fieldset disabled={busy || stale && !immutable} className="gst-legacy-export-actions"><legend>Exports (do not change review status)</legend>
        {(['Excel', 'Csv', 'Pdf', 'Json'] as const).map(format => <span key={format} className="flex flex-wrap gap-2">
          {(immutable ? ['saved'] as const : ['current', 'all'] as const).map(scope => <button type="button" className={button} key={scope} onClick={() => void run(async () => {
            const chosen = scope === 'all' ? results : current ? [current] : [];
            const download = { Excel: downloadMonthlyGstExcel, Csv: downloadMonthlyGstCsv, Pdf: downloadMonthlyGstPdf, Json: downloadMonthlyGstJson }[format];
            await download(chosen); setMessage('Exported books-based working; review status unchanged.');
           })}>Download {format === 'Json' ? 'BusinessVault working JSON' : format === 'Csv' ? 'CSV registers' : format === 'Pdf' ? 'PDF summary' : 'Excel'} ({scope === 'saved' ? 'saved snapshot' : scope === 'all' ? 'selected months' : current?.period.periodType === 'QUARTER' ? 'current quarter' : 'current month'})</button>)}
        </span>)}
      </fieldset>
    </>}

    <section id={`gst-panel-${tabs.indexOf(tab)}`} role="tabpanel" aria-labelledby={`gst-tab-${tabs.indexOf(tab)}`}>
    {tab === 'Monthly Overview' && <>
      {selectedMonthsAnalysis && <section className="gst-section-card"><div className="gst-card-heading"><div><BarChart3 size={22} /><div><h2>Selected-months analysis</h2><p>Total across {visibleResults.length} independently calculated months. This is for review only, not a combined GST return period.</p></div></div></div>
        <div className="gst-metrics">
          <button type="button" className="gst-metric gst-metric-green" onClick={() => drillSelectedMonths(selectedMonthsAnalysis.outwardNet.source_entity_ids, 'Selected months net taxable outward')}><ShoppingBag size={22} /><span><small>Net taxable outward</small><strong>{money(selectedMonthsAnalysis.outwardNet.taxable_paise)}</strong><em>From {selectedMonthsAnalysis.outwardNet.document_count} sales documents</em></span></button>
          <button type="button" className="gst-metric gst-metric-blue" onClick={() => drillSelectedMonths(visibleResults.flatMap(outputGstSourceIds), 'Selected months output GST')}><CircleDollarSign size={22} /><span><small>Output GST</small><strong>{money(taxTotalPaise(selectedMonthsAnalysis.outputLiability))}</strong><em>IGST {money(selectedMonthsAnalysis.outputLiability.igst_paise)} · CGST {money(selectedMonthsAnalysis.outputLiability.cgst_paise)} · SGST {money(selectedMonthsAnalysis.outputLiability.sgst_paise)}</em></span></button>
          <button type="button" className="gst-metric gst-metric-violet" onClick={() => drillSelectedMonths(selectedMonthsAnalysis.inwardNet.source_entity_ids, 'Selected months purchase taxable')}><PackageCheck size={22} /><span><small>Purchase taxable</small><strong>{money(selectedMonthsAnalysis.inwardNet.taxable_paise)}</strong><em>From {selectedMonthsAnalysis.inwardNet.document_count} purchase documents</em></span></button>
          <button type="button" className="gst-metric gst-metric-amber" onClick={() => drillSelectedMonths(visibleResults.flatMap(approvedBooksItcSourceIds), 'Selected months books ITC')}><ReceiptIndianRupee size={22} /><span><small>Books ITC</small><strong>{money(taxTotalPaise(selectedMonthsAnalysis.booksItc))}</strong><em>Subject to CA review</em></span></button>
          <button type="button" className="gst-metric gst-metric-rose" onClick={() => drillSelectedMonths(visibleResults.flatMap(indicativeLiabilitySourceIds), 'Selected months indicative liability')}><Landmark size={22} /><span><small>Indicative liability</small><strong>{money(taxTotalPaise(selectedMonthsAnalysis.indicativeLiability))}</strong><em>Before payment and adjustments</em></span></button>
          <button type="button" className={`gst-metric ${selectedMonthsAnalysis.blockingIssueCount ? 'gst-metric-danger' : 'gst-metric-green'}`} onClick={() => changeTab('Validation Issues')}><AlertTriangle size={22} /><span><small>Validation issues</small><strong>{selectedMonthsAnalysis.issueCount}</strong><em>{selectedMonthsAnalysis.blockingIssueCount ? `${selectedMonthsAnalysis.blockingIssueCount} blocking issues` : 'No blocking issues'}</em></span></button>
        </div>
      </section>}
      {current && <><div className="gst-metrics">
        <button type="button" className="gst-metric gst-metric-green" onClick={() => drill(current.totals.outwardNet.source_entity_ids, 'Net taxable outward')}><ShoppingBag size={22} /><span><small>Net taxable outward</small><strong>{money(current.totals.outwardNet.taxable_paise)}</strong><em>From {current.totals.outwardNet.document_count} sales documents</em></span></button>
        <button type="button" className="gst-metric gst-metric-blue" onClick={() => drill(outputGstSourceIds(current), 'Output GST')}><CircleDollarSign size={22} /><span><small>Output GST</small><strong>{money(taxTotalPaise(current.totals.outputLiability))}</strong><em>IGST {money(current.totals.outputLiability.igst_paise)} · CGST {money(current.totals.outputLiability.cgst_paise)} · SGST {money(current.totals.outputLiability.sgst_paise)}</em></span></button>
        <button type="button" className="gst-metric gst-metric-violet" onClick={() => drill(current.totals.inwardNet.source_entity_ids, 'Purchase taxable')}><PackageCheck size={22} /><span><small>Purchase taxable</small><strong>{money(current.totals.inwardNet.taxable_paise)}</strong><em>From {current.totals.inwardNet.document_count} purchase documents</em></span></button>
        <button type="button" className="gst-metric gst-metric-amber" onClick={() => drill(approvedBooksItcSourceIds(current), 'Books ITC')}><ReceiptIndianRupee size={22} /><span><small>Books ITC</small><strong>{money(taxTotalPaise(current.totals.booksItc.NET_APPROVED))}</strong><em>Subject to CA review</em></span></button>
        <button type="button" className="gst-metric gst-metric-rose" onClick={() => drill(indicativeLiabilitySourceIds(current), 'Indicative liability')}><Landmark size={22} /><span><small>Indicative liability</small><strong>{money(taxTotalPaise(current.totals.indicativeWorkingBalance))}</strong><em>Before payment and adjustments</em></span></button>
        <button type="button" className={`gst-metric ${blockingIssueCount ? 'gst-metric-danger' : 'gst-metric-green'}`} onClick={() => changeTab('Validation Issues')}><AlertTriangle size={22} /><span><small>Validation issues</small><strong>{issueCount}</strong><em>{blockingIssueCount ? `${blockingIssueCount} blocking issues` : 'No blocking issues'}</em></span></button>
      </div>
      {blockingIssueCount > 0 && <aside className="gst-issues-banner"><AlertTriangle size={24} /><div><strong>{blockingIssueCount} blocking {blockingIssueCount === 1 ? 'issue must' : 'issues must'} be fixed before finalization</strong><p>Review and resolve validation issues to ensure accurate GST reporting.</p></div><button type="button" onClick={() => changeTab('Validation Issues')}>Review issues <ChevronRight size={16} /></button></aside>}</>}
      <section className="gst-section-card" aria-labelledby="gst-period-summary-heading"><div className="gst-card-heading"><div><TableProperties size={22} /><div><h2 id="gst-period-summary-heading">Period-wise summary</h2><p>Each month is calculated independently. Select a month to see its full GST breakdown.</p></div></div></div>
        <div className="gst-period-scroll"><table className="gst-period-table" aria-label="Period-wise GST summary">
          <thead><tr><th scope="col">Period</th><th scope="col">Status</th><th scope="col" className="num">Sales documents</th><th scope="col" className="num">Taxable sales</th><th scope="col" className="num">Output GST</th><th scope="col" className="num">Taxable purchases</th><th scope="col" className="num">Input GST (ITC)</th><th scope="col" className="num">Actions</th></tr></thead>
          <tbody>{visibleResults.map(r => {
            const key = r.period.periodKey, o = r.totals.outwardNet, p = r.totals.inwardNet, open = openPeriods.includes(key);
            const name = r.period.periodType === 'MONTH' ? `${monthName(key)} ${key.slice(0, 4)}` : key;
            const blocking = r.issues.filter(i => i.severity === 'BLOCKING_ERROR'), warnings = r.issues.filter(i => i.severity === 'WARNING');
            const workingStatus = savedResult?.savedStatus ?? r.status;
            const badge = blocking.length ? ['Blocked', 'gst-badge-blocked'] : workingStatus === 'INCOMPLETE' || workingStatus === 'DRAFT' ? ['Incomplete', 'gst-badge-incomplete'] : ['Complete', 'gst-badge-complete'];
            const toggle = () => {
              setCurrentKey(key);
              setOpenPeriods(keys => open ? keys.filter(k => k !== key) : [...keys, key]);
              log.info('gst-reports', 'period breakdown toggled', { businessId, period: key, open: !open });
            };
            return <Fragment key={key}>
              <tr className={key === current?.period.periodKey ? 'current' : ''}>
                <th scope="row"><button type="button" className="gst-period-name" aria-expanded={open} aria-controls={`gst-breakdown-${key}`} aria-label={`${open ? 'Hide' : 'Show'} GST breakdown for ${name}`} onClick={toggle}><ChevronRight size={16} aria-hidden="true" />{name}</button></th>
                <td><span className={`gst-badge ${badge[1]}`} title={`Working status: ${workingStatus}`}>{badge[0]}</span></td>
                <td className="num">{metric(o.document_count, o.source_entity_ids, 'Sales documents', r, false)}</td>
                <td className="num">{metric(o.taxable_paise, o.source_entity_ids, 'Outward Taxable', r)}</td>
                <td className="num">{metric(taxTotalPaise(r.totals.outputLiability), outputGstSourceIds(r), 'Total output tax', r)}</td>
                <td className="num">{metric(p.taxable_paise, p.source_entity_ids, 'Purchase Taxable', r)}</td>
                <td className="num">{metric(taxTotalPaise(r.totals.booksItc.NET_APPROVED), approvedBooksItcSourceIds(r), 'Approved input tax credit', r)}</td>
                <td className="num"><button type="button" className="gst-row-action" onClick={() => { setCurrentKey(key); setFilter(null); setMetadata(null); setTab('Draft GSTR-3B'); log.info('gst-reports', 'period opened in draft GSTR-3B', { businessId, period: key }); }} aria-label={`Open Draft GSTR-3B for ${name}`}>GSTR-3B</button></td>
              </tr>
              {open && <tr className="gst-breakdown-row" id={`gst-breakdown-${key}`}><td colSpan={8}><div className="gst-breakdown">
                <dl><dt>Output tax</dt>{amounts.slice(1, 5).map(([amountKey, label]) => <div key={amountKey}><dd>{label}</dd><dd>{metric(r.totals.outputLiability[amountKey], outputGstSourceIds(r), `Output ${label}`, r)}</dd></div>)}
                  <div><dd>Sales round-off</dd><dd>{metric(o.round_off_paise, o.source_entity_ids, 'Outward round-off', r)}</dd></div>
                  <div><dd>Note effect</dd><dd>{metric(r.totals.outwardNotes.total_paise, r.totals.outwardNotes.source_entity_ids, 'Note effect', r)}</dd></div></dl>
                <dl><dt>Purchases</dt><div><dd>Purchase documents</dd><dd>{metric(p.document_count, p.source_entity_ids, 'Purchase documents', r, false)}</dd></div>
                  {amounts.slice(1, 5).map(([amountKey, label]) => <div key={amountKey}><dd>Purchase {label}</dd><dd>{metric(p[amountKey], p.source_entity_ids, `Purchase ${label}`, r)}</dd></div>)}</dl>
                <dl><dt>Validation</dt><div><dd>Working status</dd><dd>{workingStatus}</dd></div>
                  <div><dd>Blocking errors</dd><dd>{metric(blocking.length, blocking.map(i => i.source_entity_id), 'BLOCKING_ERROR sources', r, false)}</dd></div>
                  <div><dd>Warnings</dd><dd>{metric(warnings.length, warnings.map(i => i.source_entity_id), 'WARNING sources', r, false)}</dd></div></dl>
              </div></td></tr>}
            </Fragment>;
          })}</tbody>
        </table></div>
      </section>
      <div className="gst-overview-split">
      {(() => {
        // Sum of the selected months' own workings; the calculation itself is unchanged.
        const output = sumAmounts(visibleResults, r => r.totals.outputLiability), rcm = sumAmounts(visibleResults, r => r.totals.rcmLiability);
        const itc = sumAmounts(visibleResults, r => r.totals.booksItc.NET_APPROVED), net = sumAmounts(visibleResults, r => r.totals.indicativeWorkingBalance);
        const showRcm = amounts.slice(1, 5).some(([key]) => rcm[key] !== 0);
        const rcmIds = (key?: GstAmountKey) => visibleResults.flatMap(r => r.inwardDocuments.filter(d => d.included && d.classification === 'RCM' && (key ? d[key] !== 0 : taxTotalPaise(d) !== 0)).map(d => d.source_entity_id));
        const cell = (value: number, ids: string[], label: string, due = false) => <button type="button" className={`gst-amount ${value === 0 ? 'zero' : due && value > 0 ? 'due' : ''}`} aria-label={`${label}: ${money(value)}. Show contributing sources`} onClick={() => visibleResults.length === 1 ? drill(ids, label, visibleResults[0]) : drillSelectedMonths(ids, label)}>{money(value)}</button>;
        return <section className="gst-section-card" aria-labelledby="gst-tax-head-heading"><div className="gst-card-heading"><div><CircleDollarSign size={22} /><div><h2 id="gst-tax-head-heading">ITC and liability by tax head</h2><p>{selectedPeriod?.label ?? 'Selected period'}. Books ITC is subject to CA review and GSTR-2B reconciliation.</p></div></div></div>
          <div className="gst-period-scroll"><table className="gst-tax-head-table" aria-label="ITC and liability by tax head">
            <thead><tr><th scope="col">Tax head</th><th scope="col" className="num">Output liability</th>{showRcm && <th scope="col" className="num">Reverse charge</th>}<th scope="col" className="num">Eligible ITC</th><th scope="col" className="num">Net liability</th></tr></thead>
            <tbody>{amounts.slice(1, 5).map(([key, label]) => <tr key={key}><th scope="row">{label}</th>
              <td className="num">{cell(output[key], visibleResults.flatMap(outputGstSourceIds), `Output liability ${label}`)}</td>
              {showRcm && <td className="num">{cell(rcm[key], rcmIds(key), `Reverse charge ${label}`)}</td>}
              <td className="num">{cell(itc[key], visibleResults.flatMap(r => itcSources(r, 'NET_APPROVED', key)), `Eligible ITC ${label}`)}</td>
              <td className="num">{cell(net[key], visibleResults.flatMap(indicativeLiabilitySourceIds), `Net liability ${label}`, true)}</td></tr>)}</tbody>
            <tfoot><tr><th scope="row">Total</th>
              <td className="num">{cell(taxTotalPaise(output), visibleResults.flatMap(outputGstSourceIds), 'Output liability total')}</td>
              {showRcm && <td className="num">{cell(taxTotalPaise(rcm), rcmIds(), 'Reverse charge total')}</td>}
              <td className="num">{cell(taxTotalPaise(itc), visibleResults.flatMap(approvedBooksItcSourceIds), 'Eligible ITC total')}</td>
              <td className="num">{cell(taxTotalPaise(net), visibleResults.flatMap(indicativeLiabilitySourceIds), 'Net liability total', true)}</td></tr></tfoot>
          </table></div>
          <p className="gst-card-note">Net liability = output liability + reverse charge − eligible ITC, before payment and adjustments. A negative figure is credit available.</p>
        </section>;
      })()}
      {!immutable && <GstMonthlyChart businessId={businessId} financialYear={financialYear} frequency={frequency} revision={revision} ready={readyBusiness === businessId && !calculationBlocked} />}
      </div>
      <section className="gst-section-card" aria-label="ITC status breakdown">
        <details className="gst-disclosure" onToggle={e => log.info('gst-reports', 'ITC status breakdown toggled', { open: e.currentTarget.open })}><summary>ITC status breakdown by month</summary>
            <Table title="Monthly ITC and indicative balance by tax head" headers={['Month', 'Measure', 'IGST', 'CGST', 'SGST / UTGST', 'Cess']} rows={visibleResults.flatMap(r => [...itcStatuses, 'TOTAL_BOOKS_TAX', 'NET_APPROVED', 'INDICATIVE_BALANCE'].map(status => {
        const total = status === 'INDICATIVE_BALANCE' ? r.totals.indicativeWorkingBalance : r.totals.booksItc[status as keyof typeof r.totals.booksItc];
        return [r.period.periodKey, status, ...amounts.slice(1, 5).map(([key, label]) => metric(total[key], status === 'INDICATIVE_BALANCE' ? indicativeLiabilitySourceIds(r) : itcSources(r, status, key), `${status} ${label}`, r))];
      }))} />
          </details>
      </section>
      {!immutable && frequency === 'QRMP' && (() => {
        const period = quarterPeriod(businessId, business?.gstin ?? '', financialYear, quarter);
        const selected = results.filter(r => r.period.periodStart >= period.periodStart && r.period.periodStart < period.nextPeriodStart);
        return <section className="gst-section-card" aria-labelledby="gst-quarter-heading"><div className="gst-card-heading"><div><Landmark size={22} /><div><h2 id="gst-quarter-heading">{period.periodKey} quarter analysis, not a statutory return</h2><p>{selected.length === 3 ? 'All three months calculated independently.' : 'Partial analysis: calculate all three quarter months for a complete comparison.'}</p></div></div>
          {quarterResult && <button type="button" className="gst-button gst-button-secondary" onClick={() => { setCurrentKey(quarterResult.period.periodKey); setTab('GSTR-1 Working'); setFilter(null); setMetadata(null); }}>Open separate QRMP quarter working</button>}</div>
          <p className="gst-card-note">Monthly books comparisons retain IFF supplies. The separate quarter GSTR-1 pending register excludes already-IFF-reported sources; quarter books and Draft GSTR-3B retain them.</p>
          <details className="gst-disclosure" onToggle={e => log.info('gst-reports', 'quarter analysis tables toggled', { open: e.currentTarget.open })}><summary>Quarter working tables</summary>
          <Table title="Quarter analysis by measure" headers={['Measure', 'Analysis amount']} rows={amounts.map(([key, label]) => {
            const total = selected.reduce((sum, r) => sum + r.totals.outwardNet[key], 0);
            return [label, Number.isSafeInteger(total) ? <button type="button" className={linkButton} onClick={() => { setFilter({ ids: selected.flatMap(r => r.totals.outwardNet.source_entity_ids), label: 'Quarter analysis (selected months)', allMonths: true }); setTab('Source Transactions'); setTimeout(() => sourceHeading.current?.focus(), 0); }}> {money(total)}</button> : 'Unsafe total: analysis unavailable'];
          })} />
          <Table title="Quarter purchase, liability and ITC analysis (sum of monthly workings)" headers={['Measure', 'IGST', 'CGST', 'SGST / UTGST', 'Cess']} rows={['PURCHASE_GROSS', 'PURCHASE_NOTES', 'PURCHASE_NET', 'OUTPUT_LIABILITY', 'RCM_LIABILITY', ...itcStatuses, 'TOTAL_BOOKS_TAX', 'NET_APPROVED', 'INDICATIVE_BALANCE'].map(component => [component, ...amounts.slice(1, 5).map(([key, label]) => {
            let total = 0; const ids: string[] = [];
            for (const r of selected) {
              const purchase = component === 'PURCHASE_GROSS' ? r.totals.inwardGross : component === 'PURCHASE_NOTES' ? r.totals.inwardNotes : component === 'PURCHASE_NET' ? r.totals.inwardNet : null;
              const source = purchase ?? (component === 'OUTPUT_LIABILITY' ? r.totals.outputLiability : component === 'RCM_LIABILITY' ? r.totals.rcmLiability : component === 'INDICATIVE_BALANCE' ? r.totals.indicativeWorkingBalance : r.totals.booksItc[component as keyof typeof r.totals.booksItc]);
              total += source[key];
               ids.push(...(purchase ? purchase.source_entity_ids : component === 'OUTPUT_LIABILITY' ? outputGstSourceIds(r) : component === 'RCM_LIABILITY' ? r.inwardDocuments.filter(d => d.included && d.classification === 'RCM' && d[key] !== 0).map(d => d.source_entity_id) : component === 'INDICATIVE_BALANCE' ? indicativeLiabilitySourceIds(r) : itcSources(r, component, key)));
            }
            return Number.isSafeInteger(total) ? <button type="button" className={total === 0 ? zeroButton : linkButton} aria-label={`Quarter ${component} ${label}: ${money(total)}. Show contributing sources`} onClick={() => { setFilter({ ids: [...new Set(ids)], label: `Quarter ${component} ${label}`, allMonths: true }); setTab('Source Transactions'); }}>{money(total)}</button> : 'Unsafe total: analysis unavailable';
          })])} />
          </details>
        </section>;
      })()}
    </>}

    {!normalWorking && ['GSTR-1 Working', 'Draft GSTR-3B'].includes(tab) && <p role="status">Normal GSTR-1 / Draft GSTR-3B workings are not available for this registration type. Review the registration profile.</p>}
    {current && normalWorking && tab === 'GSTR-1 Working' && <>
      {current.period.periodType === 'QUARTER' && <>
        <Table title="Quarter GSTR-1 pending documents (already-IFF-reported sources excluded)" headers={['Document', 'Classification', ...amounts.map(a => a[1])]} rows={(current.gstr1Sections.quarterPendingDocuments ?? []).map(d => [sourceLink(d.source_entity_type, d.source_entity_id, d.document_number), d.classification, ...amountCells(d, [d.source_entity_id], 'Quarter pending', current)])} />
        <Table title="Quarter GSTR-1 pending rate rows" headers={['Source', 'GST rate', ...amounts.map(a => a[1])]} rows={(current.gstr1Sections.quarterPendingRateRows ?? []).map(r => [sourceLink(r.source_entity_type, r.source_entity_id, r.source_entity_id), `${r.tax_rate_bps / 100}%`, ...amountCells(r, [r.source_entity_id], 'Quarter pending rate', current)])} />
        <p>Remaining tables are full quarter books evidence, not the pending GSTR-1 submission register.</p>
      </>}
      <Table title={`GSTR-1 Working ${current.period.periodKey}`} headers={['Section', 'Documents', 'Recipients', 'Detail rows', ...amounts.map(a => a[1])]} rows={Object.entries(current.gstr1Sections.summaries).map(([name, s]) => [name, ...[s.document_count, s.party_count, s.detail_row_count].map((n, i) => metric(n, s.source_entity_ids, `${name} ${['documents', 'recipients', 'detail rows'][i]}`, current, false)), ...amountCells(s, s.source_entity_ids, name)])} />
      <Table title="Outward rate-wise working" headers={['Source', 'Classification', 'GST rate', 'Taxability', 'POS', ...amounts.map(a => a[1])]} rows={current.outwardRateRows.map(r => [sourceLink(r.source_entity_type, r.source_entity_id, r.source_entity_id), r.classification, `${r.tax_rate_bps / 100}%`, r.taxability, r.place_of_supply, ...amountCells(r, [r.source_entity_id], 'Outward rate row')])} />
      <Table title="HSN / SAC working" headers={['Recipient group', 'HSN / SAC', 'Historical description', 'UQC', 'Taxability', 'Quantity', ...amounts.map(a => a[1])]} rows={current.outwardHsnRows.map(r => [r.recipient_group, r.hsn, r.description, r.uqc_code ?? 'Unknown', r.taxability, metric(r.quantity_micros / 1_000_000, r.source_entity_ids, 'Quantity', current, false), ...amountCells(r, r.source_entity_ids, `HSN ${r.hsn}`)])} />
      <Table title="Documents issued" headers={['Nature', 'Series', 'From', 'To', 'Issued', 'Cancelled', 'Net issued', 'Gaps', 'Duplicates', 'Status']} rows={current.documentSeries.map(s => [s.document_nature, s.series, s.serial_from, s.serial_to, ...[s.total_issued, s.cancelled, s.net_issued].map(n => metric(n, s.source_entity_ids, 'Document series count', current, false)), s.gaps.map(g => `${g.from} to ${g.to}`).join(', '), s.duplicates.join(', '), s.status])} />
    </>}

    {current && tab === 'Purchase / Books ITC' && <>
      <p>Books ITC: subject to CA review and reconciliation with GST Portal data. Purchase tax is unreviewed until explicitly reviewed.</p>
      <form onSubmit={e => {
        e.preventDefault(); const id = String(new FormData(e.currentTarget).get('historicalSource') ?? '').trim();
        if (immutable) { setError('Saved snapshots are read-only. Return to the live working before loading sources.'); return; }
        void run(async () => {
          const loaded = await gstMonthlyReportService.loadWorkspace(businessId, [...new Set([...purchaseSources.keys(), id])]);
          if (!loaded.reviewPurchases?.some(p => p?.id === id)) throw new Error('Historical purchase was not found in this business. Check its source ID.');
          setWorkspace(loaded); setMessage('Historical purchase reference loaded. Current-month purchase totals are unchanged.');
        });
      }}><fieldset disabled={writeBlocked} className="flex flex-wrap items-end gap-3"><legend>Load an earlier purchase for reversal / reclaim</legend>
        {field('Historical purchase source ID', 'historicalSource', '', 'text', true)}<button className={button}>Load historical purchase</button>
      </fieldset></form>
      <Table title="Gross purchases, notes, and net movement" headers={['Measure', 'Documents', 'Suppliers', ...amounts.map(a => a[1])]} rows={(['inwardGross', 'inwardNotes', 'inwardNet'] as const).map(key => { const r = current.totals[key]; return [key, metric(r.document_count, r.source_entity_ids, 'Purchase documents', current, false), metric(r.party_count, r.source_entity_ids, 'Suppliers', current, false), ...amountCells(r, r.source_entity_ids, key)]; })} />
      <Table title="Purchase HSN / SAC working" headers={['HSN / SAC', 'Historical description', 'UQC', 'Taxability', ...amounts.map(a => a[1])]} rows={current.inwardHsnRows.map(r => [r.hsn, r.description, r.uqc_code ?? 'Unknown', r.taxability, ...amountCells(r, r.source_entity_ids, `Purchase HSN ${r.hsn}`)])} />
      <Table title="Books ITC review by source and head" headers={['Source', 'Head', 'Status', 'Category', 'Books tax', 'Eligible', 'Temporary reversal', 'Permanent reversal', 'Reclaimable', 'Reclaimed', 'Approved', 'Reason', 'Prior entry']} rows={current.booksItcRows.map(r => [sourceLink(r.source_entity_type, r.source_entity_id, r.source_entity_id), r.tax_head, r.status, r.category ?? 'Unknown', ...[r.books_tax_paise, r.eligible_paise, r.temporarily_reversed_paise, r.permanently_reversed_paise, r.reclaimable_paise, r.reclaimed_paise, r.approved_paise].map(n => metric(n, [r.source_entity_id], `${r.tax_head} ITC`)), r.reason, r.related_prior_entry_id])} />
      <form key={`${current.period.periodKey}-${current.sourceDataHash}`} onSubmit={e => submit(e, async data => {
        const status = String(data.get('status')) as BooksItcStatus;
        if (status === 'UNREVIEWED') throw new Error('Purchase tax is already unreviewed. Select an explicit reviewed status before saving; no entry was created.');
        const id = String(data.get('source')); const source = purchaseSources.get(id);
        if (!source) throw new Error('Select a purchase source.');
        const head = String(data.get('head')) as ReviewGstItcInput['tax_head'];
        const period = String(data.get('period'));
        const sameSource = ledger.filter(l => l.source_entity_id === id && l.source_entity_type === source.source_entity_type && l.tax_head === head);
        const effective = sameSource.filter(l => !sameSource.some(next => next.related_prior_entry_id === l.id && next.tax_period_key === l.tax_period_key && ['UNREVIEWED', 'PENDING_REVIEW'].includes(l.status)));
        const samePeriod = effective.filter(l => l.tax_period_key === period);
        const priorId = String(data.get('prior')) || null;
        const unreviewed = samePeriod.filter(l => ['UNREVIEWED', 'PENDING_REVIEW'].includes(l.status));
        if (samePeriod.some(l => !['UNREVIEWED', 'PENDING_REVIEW'].includes(l.status))) throw new Error('An effective reviewed ITC entry already exists for this source, head and period. Use a later period for a reversal/reclaim movement.');
        if (unreviewed.length > 1) throw new Error('Multiple unreviewed entries require correction before a superseding review.');
        const supersedes = unreviewed[0];
        if (supersedes && status === 'RECLAIMED') throw new Error('A reclaim must link an earlier temporary reversal, not an unreviewed entry.');
        if (supersedes && priorId && priorId !== supersedes.id) throw new Error('This review must supersede the existing unreviewed entry; clear the unrelated prior entry ID.');
        const amount = integer(data.get('amount'), 'Reviewed amount');
        const original = integer(data.get('eligible'), 'Original eligible amount');
        return gstMonthlyReportService.reviewItc({ business_id: businessId, source_entity_type: source.source_entity_type, source_entity_id: id,
          tax_period_key: period, source_period_key: source.document_date.slice(0, 7), tax_head: head,
          books_tax_paise: status === 'RECLAIMED' ? 0 : Math.abs(source[`${head.toLowerCase()}_paise` as 'igst_paise' | 'cgst_paise' | 'sgst_paise' | 'cess_paise']), category: String(data.get('category')) as ReviewGstItcInput['category'] || null,
          status, original_eligible_paise: original, temporarily_reversed_paise: status === 'TEMPORARILY_REVERSED' ? amount : 0,
          permanently_reversed_paise: status === 'PERMANENTLY_REVERSED' ? amount : 0, reclaimable_paise: ['TEMPORARILY_REVERSED', 'RECLAIMABLE'].includes(status) ? amount : 0,
          reclaimed_paise: status === 'RECLAIMED' ? amount : 0, reversal_period_key: status.includes('REVERSED') ? period : null,
          reclaim_period_key: status === 'RECLAIMED' ? period : null, reason_code: String(data.get('code')) || null,
          reason: String(data.get('reason')), related_prior_entry_id: supersedes?.id ?? priorId, user_confirmation: 1,
          reviewed_at: null, reviewed_by_device_id: active.deviceId,
        });
      })}><fieldset disabled={writeBlocked} className="grid sm:grid-cols-3 gap-3 border rounded p-3"><legend>Explicit ITC review (immutable ledger entry)</legend>
        <label>Purchase source<select className={control} name="source" required><option value="">Select source</option>{[...purchaseSources.values()].map(d => <option key={d.source_entity_id} value={d.source_entity_id}>{d.document_number} ({formatDmy(d.document_date)})</option>)}</select></label>
        <label>Tax head<select className={control} name="head">{['IGST', 'CGST', 'SGST', 'CESS'].map(h => <option key={h}>{h}</option>)}</select></label>
        <label>Review status<select className={control} name="status">{itcStatuses.map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Explicit ITC category<select className={control} name="category"><option value="">Unknown / unreviewed</option>{['IMPORT_GOODS', 'IMPORT_SERVICES', 'RCM', 'ISD', 'OTHER_ITC'].map(s => <option key={s}>{s}</option>)}</select></label>
        {field('Review / movement period (YYYY-MM)', 'period', current.period.periodKey, 'month', true)}
        {field('Original eligible amount (integer paise)', 'eligible', '', 'number', true)}
        {field('Reversal / reclaim amount (integer paise)', 'amount', '', 'number', true)}
        {field('Reason code', 'code')}{field('Review reason', 'reason', '', 'text', true)}
        {field('Prior temporary reversal entry ID (required for reclaim)', 'prior')}
        <button className={button}>Save ITC review</button>
      </fieldset></form>
      <Table title="ITC ledger reference IDs (loaded report evidence)" headers={['Entry ID', 'Source', 'Period', 'Head', 'Status', 'Prior entry']} rows={ledger.map(l => [l.id, sourceLink(l.source_entity_type, l.source_entity_id, l.source_entity_id), l.tax_period_key, l.tax_head, l.status, l.related_prior_entry_id ? <button type="button" className={linkButton} onClick={() => drill([l.related_prior_entry_id!], 'Prior temporary reversal')}>{l.related_prior_entry_id}</button> : 'None'])} />
    </>}

    {current && normalWorking && tab === 'Draft GSTR-3B' && <>
      <p>{current.gstr3bSections.disclaimer}</p>
      <Table title="Draft GSTR-3B Working" headers={['Table', 'Measure', 'Books-derived', 'GSTR-1 working', 'Approved Books ITC', 'Calculated', 'CA adjustment', 'Final working', 'Source status', 'Documents', 'Notes']} rows={current.gstr3bSections.fields.map(f => [f.table_code, f.measure, ...[f.books_derived_paise, f.gstr1_working_paise, f.approved_books_itc_paise, f.calculated_paise, f.ca_adjustment_paise, f.final_working_paise].map(n => metric(n, [...f.source_entity_ids, ...f.adjustment_ids], `${f.table_code} ${f.measure}`)), f.source_status, metric(f.source_document_count, f.source_entity_ids, 'Source documents', current, false), f.notes])} />
      <Table title="Table 3.2 interstate supplies" headers={['Place of supply', 'Recipient category', ...amounts.map(a => a[1])]} rows={current.gstr3bSections.interstateSupplies.map(s => [s.place_of_supply, s.recipient_category, ...amountCells(s, s.source_entity_ids, 'Interstate supply')])} />
      <Table title="External interest, late fee and ledger / payment components" headers={['External component', 'Measure', 'Calculated availability', 'CA adjustment', 'Final working', 'Source status', 'Evidence notes']} rows={current.gstr3bSections.fields.filter(f => f.table_code.startsWith('5.1.') || f.table_code.startsWith('6.1.')).map(f => [f.table_code, f.measure, metric(f.calculated_paise, f.source_entity_ids, `${f.table_code} calculated`), metric(f.ca_adjustment_paise, f.adjustment_ids, `${f.table_code} adjustment`), metric(f.final_working_paise, [...f.source_entity_ids, ...f.adjustment_ids], `${f.table_code} final`), f.source_status, f.notes])} />
      <p>External Table 5.1 interest / late fee and Table 6.1 cash, credit and payment components remain unavailable unless explicitly entered with CA evidence. No statutory utilization is inferred.</p>
      <form key={`${current.period.periodKey}-${current.sourceDataHash}`} onSubmit={e => submit(e, data => {
        const selected = String(data.get('head')); const table = String(data.get('table'));
        const measure = `${selected.toLowerCase()}_paise` as NonNullable<Parameters<GstMonthlyReportService['addAdjustment']>[0]['measure']>;
        const head = (selected === 'TAXABLE' ? null : selected) as ReviewGstItcInput['tax_head'] | null;
        const target = adjustmentFields.find(f => f.table_code === table && f.measure === measure);
        if (!target) throw new Error('Select a supported table and tax head from this working. No adjustment was created.');
        const calculated = target.calculated_paise;
        const delta = integer(data.get('delta'), 'CA adjustment', true);
        if (!Number.isSafeInteger((target.final_working_paise ?? 0) + delta)) throw new Error('Final adjusted amount exceeds safe integer range.');
        const attachmentId = String(data.get('attachmentId') ?? '').trim() || null;
        if (supportingFile && attachmentId) throw new Error('Choose a supporting file or existing attachment ID, not both.');
        return gstMonthlyReportService.addAdjustment({ business_id: businessId, report_run_id: null, tax_period_key: current.period.periodKey,
          report_type: 'GSTR3B_DRAFT', table_code: table, tax_head: head, measure, original_paise: calculated, adjustment_paise: delta,
          adjusted_paise: (target.final_working_paise ?? 0) + delta, reason: String(data.get('reason')), note: String(data.get('note')),
          supporting_attachment_id: attachmentId, source: 'USER', actor_id: null, device_id: active.deviceId ?? '',
          ...(supportingFile ? { supportingFile: { filename: supportingFile.name, mimeType: supportingFile.type || 'application/octet-stream', blob: supportingFile } } : {}),
        });
      })}><fieldset disabled={writeBlocked || !active.deviceId} className="grid sm:grid-cols-3 gap-3 border rounded p-3"><legend>Add immutable CA adjustment for {current.period.periodKey}</legend>
        <label>Table code<select className={control} name="table" value={selectedAdjustmentTable} onChange={e => setAdjustmentTable(e.target.value)}>{adjustmentTables.map(t => <option key={t}>{t}</option>)}</select></label>
        <label>Adjustment tax head<select key={selectedAdjustmentTable} className={control} name="head">{adjustmentHeads.map(h => <option key={h}>{h}</option>)}</select></label>
        {!adjustmentTables.length && <p>No supported tax-head adjustment fields are available in this working.</p>}
        {field('Signed adjustment (integer paise)', 'delta', '', 'number', true)}{field('Adjustment reason', 'reason', '', 'text', true)}{field('CA note', 'note')}
        {field('Supporting attachment ID (optional, existing business attachment)', 'attachmentId')}
        <label>Supporting file (optional)<input className={control} type="file" onChange={e => setSupportingFile(e.target.files?.[0] ?? null)} /></label>
        <p className="text-sm">TAXABLE adjusts the taxable measure, not a tax liability head. Files use the existing business attachment and backup pipeline.</p>
        <button className={button} disabled={!adjustmentTables.length}>Add CA adjustment</button>
      </fieldset></form>
    </>}

    {current && tab === 'Validation Issues' && <>
      <Table title="Validation and exceptions" headers={['Severity', 'Code', 'Source', 'Field', 'Message', 'Recommended correction']} rows={current.issues.map(i => [i.severity, i.code, <button type="button" className={linkButton} onClick={() => drill([i.source_entity_id], i.code)}>{i.document_number ?? i.source_entity_id}</button>, i.field, i.message, i.recommended_correction])} />
      <Table title="Source reconciliation (integer paise variance)" headers={['Code', 'Status', 'Source documents', 'Section documents', 'Detail rows', 'Parties', ...amounts.map(a => `${a[1]} variance`), 'Message']} rows={current.reconciliations.map(r => [r.code, r.status, ...[r.source_document_count, r.section_document_count, r.detail_row_count, r.party_count].map(n => metric(n, r.source_entity_ids, r.code, current, false)), ...amountCells(r.variance, r.source_entity_ids, 'Variance'), r.message])} />
    </>}

    {tab === 'Source Transactions' && <>
      <h2 ref={sourceHeading} tabIndex={-1} className="font-semibold">Source transactions{filter ? `: ${filter.label}` : ''}</h2>
      <details className="border rounded p-3"><summary className="font-semibold cursor-pointer">Add independent GST credit / debit note</summary>
        <form key={`note-${businessId}-${current?.period.periodKey}`} className="mt-3 space-y-3" onSubmit={e => submit(e, async data => {
          const lines: SaveGstNoteInput['lines'] = noteLines.map((id, index) => {
            const prefix = `line-${id}-`;
            const tax = { taxable_paise: integer(data.get(`${prefix}taxable_paise`), `Line ${index + 1} taxable`), igst_paise: integer(data.get(`${prefix}igst_paise`), `Line ${index + 1} IGST`), cgst_paise: integer(data.get(`${prefix}cgst_paise`), `Line ${index + 1} CGST`), sgst_paise: integer(data.get(`${prefix}sgst_paise`), `Line ${index + 1} SGST`), cess_paise: integer(data.get(`${prefix}cess_paise`), `Line ${index + 1} cess`) };
            const total = Object.values(tax).reduce((sum, value) => sum + value, 0);
            if (!Number.isSafeInteger(total)) throw new Error(`Line ${index + 1} total exceeds safe integer range.`);
            return { ...tax, id: `line-${id}`, line_no: index + 1, description: String(data.get(`${prefix}description`)), hsn: String(data.get(`${prefix}hsn`)),
              qty_micros: integer(data.get(`${prefix}qty_micros`), `Line ${index + 1} quantity micros`), tax_rate_bps: integer(data.get(`${prefix}tax_rate_bps`), `Line ${index + 1} GST rate basis points`),
              uqc_code: String(data.get(`${prefix}uqc_code`)) || null, goods_or_service: String(data.get(`${prefix}goods_or_service`)) as 'GOODS' | 'SERVICE',
              taxability: String(data.get(`${prefix}taxability`)) as NonNullable<SaveGstNoteInput['lines'][number]['taxability']>, snapshot_source: 'NATIVE', line_total_paise: total };
          });
          const totals = { taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
          for (const line of lines) for (const key of Object.keys(totals) as Array<keyof typeof totals>) {
            totals[key] += line[key];
            if (!Number.isSafeInteger(totals[key])) throw new Error('Note header total exceeds safe integer range.');
          }
          const preRound = Object.values(totals).reduce((sum, value) => sum + value, 0);
          const roundOff = integer(data.get('noteRoundOff'), 'Note round-off', true);
          if (!Number.isSafeInteger(preRound) || !Number.isSafeInteger(preRound + roundOff) || preRound + roundOff < 0) throw new Error('Note total must be nonnegative safe integer paise.');
          const sourceId = String(data.get('noteOriginalId')).trim() || null;
          const sourceType = String(data.get('noteOriginalType')) as SaveGstNoteInput['original_source_entity_type'];
          if (sourceId && !sourceType) throw new Error('Select the original source type for the original source ID.');
          await gstMonthlyReportService.saveNote({ ...totals, business_id: businessId, direction: noteDirection,
            note_type: String(data.get('noteType')) as SaveGstNoteInput['note_type'], note_number: String(data.get('noteNumber')), note_date: String(data.get('noteDate')),
            party_id: String(data.get('noteParty')).trim(), place_of_supply: String(data.get('notePos')), is_interstate: data.get('noteInterstate') === 'on' ? 1 : 0,
            supplier_state_code: String(data.get('noteSupplierState')) || null, original_source_entity_type: sourceId ? sourceType : null, original_source_entity_id: sourceId,
            pre_round_total_paise: preRound, round_off_paise: roundOff, total_paise: preRound + roundOff, lines });
        })}><fieldset disabled={writeBlocked || !current} className="space-y-3"><legend>Historical note identity and lines</legend>
          <p className="text-sm">Independent notes are not sales returns or stock movements. Original linkage is optional; use the correct existing customer / supplier source ID. Monetary amounts are positive integer paise; credit / debit meaning determines report sign. Headers are exact sums of these historical lines, plus explicit round-off.</p>
          <div className="grid sm:grid-cols-3 gap-3">
            <label>Note direction<select className={control} value={noteDirection} onChange={e => setNoteDirection(e.target.value as typeof noteDirection)}><option>OUTWARD</option><option>INWARD</option></select></label>
            <label>Note type<select className={control} name="noteType"><option>CREDIT_NOTE</option><option>DEBIT_NOTE</option></select></label>
            {field('Note number', 'noteNumber', '', 'text', true)}{field('Note date', 'noteDate', current ? `${current.period.periodKey}-01` : today, 'date', true)}
            {field('Note party source ID', 'noteParty', '', 'text', true)}{field('Note POS state code', 'notePos', '', 'text', true)}
            {noteDirection === 'INWARD' && field('Note supplier state code', 'noteSupplierState', '', 'text', true)}
            <label><input type="checkbox" name="noteInterstate" /> Note interstate supply</label>
            <label>Note original source type<select className={control} name="noteOriginalType"><option value="">Delinked / none</option>{['INVOICE', 'SALES_RETURN', 'PURCHASE', 'PURCHASE_RETURN', 'GST_NOTE'].map(type => <option key={type}>{type}</option>)}</select></label>
            {field('Note original source ID (optional)', 'noteOriginalId')}{field('Note round-off (signed integer paise)', 'noteRoundOff', '0', 'number', true)}
          </div>
          <Table title="Known party source IDs from report evidence" headers={['Type', 'Party ID', 'Name']} rows={['CUSTOMER', 'SUPPLIER'].flatMap(type => manifestRows<{ id: string; name: string }>(type).map(p => [type, p.id, p.name]))} />
          {noteLines.map((id, index) => <fieldset key={id} className="border rounded p-3 grid sm:grid-cols-3 gap-3"><legend>Historical note line {index + 1}</legend>
            {field(`Line ${index + 1} description`, `line-${id}-description`, '', 'text', true)}{field(`Line ${index + 1} HSN / SAC`, `line-${id}-hsn`, '', 'text', true)}{field(`Line ${index + 1} UQC`, `line-${id}-uqc_code`, '', 'text', true)}
            <label>Line {index + 1} goods / service<select className={control} name={`line-${id}-goods_or_service`}><option>GOODS</option><option>SERVICE</option></select></label>
            <label>Line {index + 1} taxability<select className={control} name={`line-${id}-taxability`}>{['TAXABLE', 'ZERO_RATED', 'NIL_RATED', 'EXEMPT', 'NON_GST'].map(type => <option key={type}>{type}</option>)}</select></label>
            {field(`Line ${index + 1} quantity (integer micros)`, `line-${id}-qty_micros`, '1000000', 'number', true)}{field(`Line ${index + 1} GST rate (basis points)`, `line-${id}-tax_rate_bps`, '', 'number', true)}
            {amounts.slice(0, 5).map(([key, label]) => <span key={key}>{field(`Line ${index + 1} ${label} (integer paise)`, `line-${id}-${key}`, key === 'taxable_paise' ? '' : '0', 'number', true)}</span>)}
            <button type="button" className={button} disabled={noteLines.length === 1} onClick={() => setNoteLines(ids => ids.filter(value => value !== id))}>Remove note line {index + 1}</button>
          </fieldset>)}
          <button type="button" className={button} onClick={() => setNoteLines(ids => [...ids, nextNoteLine.current++])}>Add historical note line</button>
          <button className={button}>Save independent GST note</button>
        </fieldset></form>
      </details>
      {filter && <button type="button" className={button} onClick={() => setFilter(null)}>Clear source filter</button>}
      <Table title="Contributing documents" headers={['Source', 'Type', 'Date', 'Party', 'GSTIN', 'Classification', 'POS', 'Inclusion', ...amounts.map(a => a[1]), 'Edit']} rows={(filter?.allMonths ? allDocuments : documents).filter(d => !filter || filter.ids.includes(d.source_entity_id)).map(d => [sourceLink(d.source_entity_type, d.source_entity_id, d.document_number), d.source_entity_type, d.document_date, d.party_name, d.party_gstin, d.classification, d.place_of_supply, d.included ? 'Included' : d.exclusion_reason, ...amountCells(d, [d.source_entity_id], d.document_number, visibleResults.find(r => r.period.periodKey === d.tax_period_key)), <button type="button" className={button} disabled={writeBlocked} onClick={() => editMetadata(d)}>Edit classification</button>])} />
      <Table title="Historical ITC source references (not current purchase-book totals)" headers={['Source', 'Date', 'IGST', 'CGST', 'SGST / UTGST', 'Cess']} rows={historicalReferences.filter(p => !filter || filter.ids.includes(p.id)).map(p => [sourceLink('ITC_SOURCE_PURCHASE', p.id, p.bill_number), p.bill_date, ...[p.igst_paise, p.cgst_paise, p.sgst_paise, p.cess_paise].map(n => metric(n, [p.id], 'Historical source tax'))])} />
      <Table title="ITC review history" headers={['Entry ID', 'Source', 'Period', 'Head', 'Status', 'Reason', 'Related prior entry']} rows={ledger.filter(l => !filter || filter.ids.includes(l.id) || filter.ids.includes(l.source_entity_id)).map(l => [l.id, sourceLink(l.source_entity_type, l.source_entity_id, l.source_entity_id), l.tax_period_key, l.tax_head, l.status, l.reason, l.related_prior_entry_id])} />
      <Table title="Contributing source manifest / audit evidence" headers={['Type', 'ID', 'Version', 'Effect', 'Evidence', 'Classification']} rows={(filter?.allMonths ? evidenceResults.flatMap(r => r.sourceManifest) : current?.sourceManifest ?? []).filter(m => !filter || filter.ids.includes(m.entity_id)).map(m => [m.entity_type, sourceLink(m.entity_type, m.entity_id, m.entity_id), m.entity_version, m.report_effect, <details><summary>View source evidence</summary><pre className="whitespace-pre-wrap max-w-lg">{JSON.stringify(m.content, null, 2)}</pre></details>, ['ADVANCE', 'GST_NOTE'].includes(m.entity_type) && !documents.some(d => d.source_entity_id === m.entity_id) ? <button type="button" className={button} disabled={writeBlocked} onClick={() => editMetadata({ source_entity_type: m.entity_type as 'ADVANCE' | 'GST_NOTE', source_entity_id: m.entity_id })}>Edit classification {m.entity_id}</button> : null])} />
      {metadata && <form onSubmit={e => submit(e, () => {
        for (const [label, value] of [['Previously reported values', metadata.previously_reported_values_json], ['Advance GST lines', metadata.advance_gst_json], ['Advance offsets', metadata.advance_adjustments_json]]) {
          if (value) { try { JSON.parse(value); } catch { throw new Error(`${label} must be valid JSON.`); } }
        }
        return gstMonthlyReportService.saveDocumentMetadata({ ...metadata, classification_source: 'USER_CAPTURED' });
      })}><fieldset disabled={writeBlocked} className="grid sm:grid-cols-3 gap-3 border rounded p-3"><legend>Explicit classification for {metadata.source_entity_id}</legend>
        <p className="sm:col-span-3">Unknown fields remain unset. A zero tax rate does not imply nil-rated, exempt or non-GST. Saved changes require recalculation.</p>
        <label>Document type<select className={control} value={metadata.document_type} onChange={e => setMetadata({ ...metadata, document_type: e.target.value as typeof metadata.document_type })}>{['TAX_INVOICE', 'BILL_OF_SUPPLY', 'CREDIT_NOTE', 'DEBIT_NOTE', 'RECEIPT_VOUCHER', 'REFUND_VOUCHER', 'ADVANCE_ADJUSTMENT', 'IMPORT_BILL_OF_ENTRY'].map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Supply / explicit zero-tax category<select className={control} value={metadata.supply_category ?? ''} onChange={e => setMetadata({ ...metadata, supply_category: e.target.value as typeof metadata.supply_category || null })}><option value="">Unknown</option>{['DOMESTIC', 'EXPORT_WITH_PAYMENT', 'EXPORT_WITHOUT_PAYMENT', 'SEZ_WITH_PAYMENT', 'SEZ_WITHOUT_PAYMENT', 'DEEMED_EXPORT', 'NIL_RATED', 'EXEMPT', 'NON_GST'].map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Recipient category<select className={control} value={metadata.recipient_category ?? ''} onChange={e => setMetadata({ ...metadata, recipient_category: e.target.value as typeof metadata.recipient_category || null })}><option value="">Unknown</option>{['REGISTERED', 'UNREGISTERED', 'COMPOSITION', 'UIN', 'SEZ', 'OVERSEAS', 'UNKNOWN'].map(s => <option key={s}>{s}</option>)}</select></label>
        {([
          ['place_of_supply_state_code', 'POS state code', 'text'], ['shipping_bill_number', 'Shipping bill number', 'text'], ['shipping_bill_date', 'Shipping bill date', 'date'], ['port_code', 'Port code', 'text'],
          ['ecommerce_operator_gstin', 'E-commerce operator GSTIN', 'text'], ['ecommerce_reporting_type', 'E-commerce reporting type', 'text'],
          ['original_document_number', 'Original document number', 'text'], ['original_document_date', 'Original document date', 'date'], ['original_return_period', 'Original reporting month', 'month'],
          ['reporting_period_override', 'Reporting month override', 'month'], ['original_source_entity_id', 'Original source ID', 'text'],
          ['iff_reported_period', 'IFF-reported month', 'month'], ['recipient_uin', 'Recipient UIN (not GSTIN)', 'text'],
          ['recipient_identity_reviewed_at', 'Recipient identity reviewed at (ISO timestamp)', 'text'], ['recipient_identity_review_reason', 'Recipient identity review reason', 'text'],
        ] as const).map(([key, label, type]) => <label key={key}>{label}<input className={control} type={type} value={metadata[key] ?? ''} onChange={e => setMetadata({ ...metadata, [key]: e.target.value || null })} /></label>)}
        <label>Amendment kind<select className={control} value={metadata.amendment_kind ?? ''} onChange={e => setMetadata({ ...metadata, amendment_kind: e.target.value || null })}><option value="">None / unknown</option>{['INTERNAL_UNFILED_EDIT', 'SAME_PERIOD_GSTR1A', 'OLDER_PERIOD_AMENDMENT'].map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Original source type<select className={control} value={metadata.original_source_entity_type ?? ''} onChange={e => setMetadata({ ...metadata, original_source_entity_type: e.target.value as typeof metadata.original_source_entity_type || null })}><option value="">Unknown</option>{['INVOICE', 'SALES_RETURN', 'PURCHASE', 'PURCHASE_RETURN', 'EXPENSE', 'ADVANCE', 'GST_NOTE'].map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Previously reported integer-paise values (JSON)<textarea className={control} value={metadata.previously_reported_values_json ?? ''} onChange={e => setMetadata({ ...metadata, previously_reported_values_json: e.target.value || null })} /></label>
        <p className="sm:col-span-3 text-sm">Amendments changing recipient, POS, supply category or ECO must preserve the original classification dimensions and historical lines in the previously reported JSON. UIN and composition recipient identity require an explicit review timestamp and reason.</p>
        <label>Advance GST historical lines (JSON)<textarea className={control} value={metadata.advance_gst_json ?? ''} onChange={e => setMetadata({ ...metadata, advance_gst_json: e.target.value || null })} /><span className="text-sm">Object with lines: historical note-line snapshots in integer paise, micros and basis points.</span></label>
        <label>Final-invoice advance offsets (JSON)<textarea className={control} value={metadata.advance_adjustments_json ?? ''} onChange={e => setMetadata({ ...metadata, advance_adjustments_json: e.target.value || null })} /><span className="text-sm">Array with advance_id, taxable_paise and each tax head; mixed lines also identify advance_line_id.</span></label>
        {([['reverse_charge', 'Reverse charge'], ['section_52_tcs', 'Section 52 TCS'], ['tax_on_advance_applicable', 'Tax on advance applicable']] as const).map(([key, label]) => <label key={key}>{label}<select className={control} value={metadata[key] ?? ''} onChange={e => setMetadata({ ...metadata, [key]: e.target.value === '' ? null : Number(e.target.value) as 0 | 1 })}><option value="">Unknown</option><option value="0">No</option><option value="1">Yes</option></select></label>)}
        <label>Section 9(5) role<select className={control} value={metadata.section_9_5_role ?? ''} onChange={e => setMetadata({ ...metadata, section_9_5_role: e.target.value as typeof metadata.section_9_5_role || null })}><option value="">Unknown</option>{['NONE', 'SUPPLIER', 'ECO'].map(s => <option key={s}>{s}</option>)}</select></label>
        <button className={button}>Save source classification</button><button type="button" className={button} onClick={() => setMetadata(null)}>Cancel classification edit</button>
      </fieldset></form>}
    </>}

    {current && current.period.periodType === 'MONTH' && <form key={`nil-${current.period.periodKey}-${current.sourceDataHash}`} onSubmit={e => {
      e.preventDefault();
      if (writeBlocked || !current.issues.some(i => i.code === 'NIL_PERIOD_NOT_CONFIRMED')) return;
      if (!window.confirm(`Confirm ${current.period.periodKey} books are complete and genuinely nil? This records completeness against the current source hash; it does not file a return.`)) return;
      void run(() => gstMonthlyReportService.confirmNilPeriod(businessId, current.period.periodKey, current.sourceDataHash, current.period.filingFrequency), true);
    }}><fieldset disabled={writeBlocked || !current.issues.some(i => i.code === 'NIL_PERIOD_NOT_CONFIRMED')} className="border rounded p-3 space-y-2"><legend>Nil period completeness</legend><label className="block"><input type="checkbox" required /> I confirm all source transactions for this month have been recorded and the books are genuinely nil.</label><button className={button}>Confirm nil period completeness</button></fieldset></form>}

    {current && <fieldset disabled={busy || stale || immutable || current.status !== 'READY_FOR_CA_REVIEW'} className="flex flex-wrap gap-2"><legend>Save current working snapshot</legend>
      {(['REVIEWED', 'FINALIZED_WORKING'] as const).map(status => <button type="button" className={button} key={status} onClick={() => {
        if (immutable) return;
        if (!window.confirm(`Save ${current.period.periodKey} as ${status}? This snapshot is immutable and cannot be edited or undone. Later recalculation creates a new run. This is not filing.`)) return;
        void run(async () => { await gstMonthlyReportService.saveReport(current, status); setWorkspace(await gstMonthlyReportService.loadWorkspace(businessId)); setMessage(`Saved ${status} snapshot. No return has been filed.`); });
      }}>{status === 'REVIEWED' ? 'Save reviewed snapshot' : 'Finalize working snapshot'}</button>)}
    </fieldset>}

    {tab === 'Saved Reviews / Audit' && <Table title="Saved immutable workings" headers={['Period', 'Status', 'GSTIN', 'Rules', 'Generated', 'Reviewed', 'Finalized', 'Source comparison', 'Details']} rows={(workspace?.savedRuns ?? []).map(saved => {
      const live = results.find(r => r.period.periodKey === saved.tax_period_key);
      return [saved.tax_period_key, saved.status, saved.gstin_snapshot, saved.rule_set_version, saved.generated_at, saved.reviewed_at, saved.finalized_at,
        live && !stale ? live.sourceDataHash === saved.source_data_hash ? 'Unchanged source hash' : 'STALE: sources changed; recalculate and create a new snapshot' : 'Not checked: calculate this month',
        <div className="space-y-2"><button type="button" className={button} disabled={busy} onClick={() => void run(async () => { const loaded = await gstMonthlyReportService.loadSavedReport(businessId, saved.id); setSavedResult(loaded); setMetadata(null); setFilter(null); setTab('Monthly Overview'); setMessage('Opened the original immutable snapshot, not a recalculation.'); })}>Open saved snapshot {saved.id}</button><details><summary>Snapshot details</summary><dl className="whitespace-normal max-w-lg"><dt>Run ID</dt><dd>{saved.id}</dd><dt>Source hash</dt><dd className="break-all">{saved.source_data_hash}</dd><dt>Supersedes</dt><dd>{saved.supersedes_report_run_id ?? 'None'}</dd><dt>Canonical attachment ID</dt><dd>{saved.source_artifact_attachment_id}</dd><dt>Totals (integer paise)</dt><dd><pre className="whitespace-pre-wrap">{saved.totals_json}</pre></dd></dl></details></div>];
    })} />}
    {tab === 'Saved Reviews / Audit' && workspace?.auditLog && <Table title="GST audit log" headers={['Time', 'Action', 'Entity', 'Actor', 'Evidence']} rows={workspace.auditLog.map(a => [a.at, a.action, `${a.entity_type}:${a.entity_id}`, a.actor, <details><summary>Before / after</summary><pre className="whitespace-pre-wrap max-w-lg">{JSON.stringify({ before: a.before, after: a.after }, null, 2)}</pre></details>])} />}
    {!visibleResults.length && tab !== 'Saved Reviews / Audit' && <section className="gst-empty-state"><Calculator size={24} /><div><strong>Select months and calculate reports</strong><p>Choose one or more GST tax months to prepare independent books-based workings.</p></div></section>}
    </section>
  </main>;
}
