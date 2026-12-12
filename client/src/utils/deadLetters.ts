// Reads dead-letter exports (JSON or CSV), groups them by error, event type or aggregate and
// writes replay lists. Pure functions: no DOM, no network, so every rule here is covered by
// unit tests and runs the same in the console and the browser demo.
import type { OutboxEvent } from '../../../shared/types.js';
import { MAX_EVENT_ID_LENGTH } from '../../../shared/outbox-logic.js';

export interface DeadLetterRecord {
  id: string;
  type: string;
  payload: unknown;
  retryCount: number;
  lastError: string;
  /** Only present when the file had it. */
  createdAt?: string;
  /** Only present when the file had it. */
  aggregateId?: string;
}

export interface ErrorGroup {
  /** The group's label. For error groups this is the normalized error: numbers, ids and times are replaced so similar failures share a group. */
  key: string;
  /** The first raw error seen for this group, shown next to the key. */
  sample: string;
  /** Up to three different raw errors from the group. */
  examples: string[];
  /** How many different normalized errors the group holds (1 for an error group). */
  errorKinds: number;
  records: DeadLetterRecord[];
  types: string[];
  minAttempts: number;
  maxAttempts: number;
}

/** One problem found while reading a file. */
export interface ImportIssue {
  /** A problem with one row or item, or with the whole file. */
  scope: 'file' | 'row';
  /** Line number in a CSV, JSON position or index in a JSON file, or 0 for the whole file. Used to keep the list in file order. */
  position: number;
  /** The problem as shown in the import report, led by the line (CSV) or JSON path. */
  text: string;
  /** The problem as the strict reader throws it, led by the file name. */
  legacy: string;
  /** The same id appearing twice. */
  duplicate?: boolean;
  /** Rows before the problem were read; only an unclosed quote is like this. */
  partial?: boolean;
}

export class DeadLetterParseError extends Error {
  constructor(
    message: string,
    /** What was wrong in the file, when the problem came from its rows. */
    readonly issues: ImportIssue[] = [],
  ) {
    super(message);
    this.name = 'DeadLetterParseError';
  }
}

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_RECORDS = 10_000;
export const NO_ERROR_KEY = '(no error recorded)';
export const NO_AGGREGATE_KEY = '(no aggregate id)';
/** Problems listed after an import; the count of the rest is still reported. */
export const MAX_REPORTED_ISSUES = 50;

/** The message for a file over the size limit, or null when it fits. */
export function fileSizeProblem(fileName: string, bytes: number): string | null {
  if (bytes <= MAX_FILE_BYTES) return null;
  const limit = MAX_FILE_BYTES / 1024 / 1024;
  const size = (bytes / 1024 / 1024).toFixed(1);
  const shown = Number(size) <= limit ? `${bytes.toLocaleString('en-US')} bytes` : `${size} MB`;
  return `${fileName} is ${shown}; the limit is ${limit} MB. Split the file or remove rows you do not need.`;
}

const CSV_COLUMNS = ['id', 'type', 'payload', 'retry_count', 'last_error'] as const;
const CSV_OPTIONAL_COLUMNS = ['created_at', 'aggregate_id'] as const;

type FieldName = 'id' | 'type' | 'payload' | 'retryCount' | 'lastError' | 'createdAt' | 'aggregateId';

// Each field accepts the column name from the CSV header and the field name the
// OutboxRelay API uses, so a saved `GET /api/outbox/events?status=DEAD_LETTER`
// response (its `data` array) loads without editing.
const FIELD_ALIASES: Record<FieldName, readonly string[]> = {
  id: ['id'],
  type: ['type', 'eventType'],
  payload: ['payload'],
  retryCount: ['retry_count', 'retryCount'],
  lastError: ['last_error', 'errorMessage'],
  createdAt: ['created_at', 'createdAt'],
  aggregateId: ['aggregate_id', 'aggregateId'],
};

/** A problem with one field of one row; the reader turns it into an ImportIssue. */
class RowProblem extends Error {
  constructor(
    readonly detail: string,
    /** The field's name as the strict reader prints it, and the key to use in a JSON path. */
    readonly field?: { label: string; key: string },
  ) {
    super(detail);
  }
}

interface Locator {
  json: boolean;
  /** "row 3" or "item 3": the strict reader's wording. */
  legacy: string;
  /** "line 3" or "$[3]": the report's wording. */
  text: string;
  position: number;
}

const csvLocator = (line: number): Locator => ({ json: false, legacy: `row ${line}`, text: `line ${line}`, position: line });
const jsonLocator = (index: number): Locator => ({ json: true, legacy: `item ${index}`, text: `$[${index}]`, position: index });

function rowIssue(fileName: string, where: Locator, problem: RowProblem): ImportIssue {
  const field = problem.field;
  const legacyField = field ? `, ${field.label}` : '';
  const textField = field ? (where.json ? `.${field.key}` : `, ${field.key}`) : '';
  return {
    scope: 'row',
    position: where.position,
    legacy: `${fileName}, ${where.legacy}${legacyField}: ${problem.detail}`,
    text: `${where.text}${textField}: ${problem.detail}`,
  };
}

function fileIssue(message: string, extra: Partial<ImportIssue> = {}): ImportIssue {
  return { scope: 'file', position: 0, text: message, legacy: message, ...extra };
}

interface ReadResult {
  format: 'csv' | 'json';
  records: DeadLetterRecord[];
  issues: ImportIssue[];
  /** Rows or items read, including the ones with problems. */
  totalRows: number;
  /** Rows or items left out because of a problem. */
  skipped: number;
  ignoredColumns: string[];
}

function rejected(format: ReadResult['format'], message: string): ReadResult {
  return { format, records: [], issues: [fileIssue(message)], totalRows: 0, skipped: 0, ignoredColumns: [] };
}

function readFile(fileName: string, text: string): ReadResult {
  const body = text.replace(/^﻿/, '');
  const lower = fileName.toLowerCase();
  const looksJson = lower.endsWith('.json') || (!lower.endsWith('.csv') && /^\s*[[{]/.test(body));
  const format = looksJson ? 'json' : 'csv';
  if (body.trim() === '') return rejected(format, `${fileName} is empty.`);
  return looksJson ? readJson(fileName, body) : readCsv(fileName, body);
}

function describeJsonError(err: unknown, text: string): string {
  const raw = err instanceof Error ? err.message : 'parse error';
  // Some engines quote the whole document; keep the message short and add the line when it is only a position.
  const message = raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
  const position = /position (\d+)/.exec(raw);
  if (position && !/line \d+/.test(raw)) {
    const before = text.slice(0, Number(position[1]));
    const line = before.split('\n').length;
    const column = before.length - before.lastIndexOf('\n');
    return `${message} (line ${line}, column ${column})`;
  }
  return message;
}

function readJson(fileName: string, text: string): ReadResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return rejected('json', `${fileName} is not valid JSON: ${describeJsonError(err, text)}.`);
  }
  // Accept the API envelope ({ success, data: [...] }) as well as a bare array.
  if (isObject(data) && Array.isArray(data.data)) data = data.data;
  if (!Array.isArray(data)) {
    return rejected('json', `${fileName}: expected a JSON array of events at the top level.`);
  }
  if (data.length === 0) return rejected('json', `${fileName} has no dead-letter rows.`);
  if (data.length > MAX_RECORDS) return rejected('json', `${fileName} has ${data.length} rows; the limit is ${MAX_RECORDS}.`);

  const records: DeadLetterRecord[] = [];
  const issues: ImportIssue[] = [];
  const seen = new Map<string, Locator>();
  data.forEach((item, index) => {
    const where = jsonLocator(index);
    try {
      const record = readJsonItem(item);
      const first = seen.get(record.id);
      if (first) throw new DuplicateId(record.id, first);
      seen.set(record.id, where);
      records.push(record);
    } catch (problem) {
      issues.push(toIssue(fileName, where, problem));
    }
  });
  return { format: 'json', records, issues, totalRows: data.length, skipped: issues.length, ignoredColumns: [] };
}

class DuplicateId extends RowProblem {
  constructor(id: string, readonly first: Locator) {
    super(`id "${id}" already appears at ${first.legacy}.`);
  }
}

function toIssue(fileName: string, where: Locator, problem: unknown): ImportIssue {
  if (!(problem instanceof RowProblem)) throw problem;
  const issue = rowIssue(fileName, where, problem);
  if (problem instanceof DuplicateId) {
    return { ...issue, duplicate: true, text: `${where.text}: id already appears at ${problem.first.text}.` };
  }
  return issue;
}

function readJsonItem(item: unknown): DeadLetterRecord {
  if (!isObject(item)) throw new RowProblem('expected an object.');
  const record: DeadLetterRecord = {
    id: requireText(item, 'id'),
    type: requireText(item, 'type'),
    payload: pick(item, 'payload') ?? null,
    retryCount: requireCount(item),
    lastError: optionalError(item),
  };
  const createdAt = pick(item, 'createdAt');
  if (createdAt !== undefined && createdAt !== null) record.createdAt = readDate(createdAt, 'createdAt', item);
  const aggregateId = pick(item, 'aggregateId');
  if (aggregateId !== undefined && aggregateId !== null) {
    if (typeof aggregateId !== 'string') throw problemFor('aggregateId', item, `expected text or null, found ${typeof aggregateId}.`);
    if (aggregateId.trim() !== '') record.aggregateId = aggregateId.trim();
  }
  return record;
}

function readCsv(fileName: string, text: string): ReadResult {
  const { rows: all, unclosedLine } = tokenizeCsv(text);
  const rows = all.filter((row) => !(row.cells.length === 1 && row.cells[0].trim() === ''));
  const issues: ImportIssue[] = [];
  if (unclosedLine !== undefined) {
    const message = `${fileName}, line ${unclosedLine}: a quoted field is never closed.`;
    issues.push(fileIssue(`line ${unclosedLine}: a quoted field is never closed, so the rest of the file was not read.`, { legacy: message, position: unclosedLine, partial: true }));
  }
  if (rows.length === 0) {
    return rejected('csv', unclosedLine === undefined ? `${fileName} is empty.` : `${fileName}, line ${unclosedLine}: a quoted field is never closed.`);
  }

  const header = rows[0].cells.map((cell) => cell.trim().toLowerCase());
  const headerLine = rows[0].line;
  const missing = CSV_COLUMNS.filter((column) => !header.includes(column));
  if (missing.length > 0) {
    const detail = `missing column${missing.length > 1 ? 's' : ''} ${missing.join(', ')}. Expected ${CSV_COLUMNS.join(',')}.`;
    const problem = fileIssue(`${fileName}, line ${headerLine}: ${detail}`, { legacy: `${fileName}, row ${headerLine}: ${detail}` });
    return { format: 'csv', records: [], issues: [...issues, problem], totalRows: 0, skipped: 0, ignoredColumns: [] };
  }
  const repeated = header.find((name, index) => name !== '' && header.indexOf(name) !== index);
  if (repeated !== undefined) {
    return rejected('csv', `${fileName}, line ${headerLine}: the column ${repeated} appears more than once.`);
  }
  const known: string[] = [...CSV_COLUMNS, ...CSV_OPTIONAL_COLUMNS];
  const ignoredColumns = header.filter((name) => name !== '' && !known.includes(name));
  const dataRows = rows.slice(1);
  if (dataRows.length === 0 && unclosedLine === undefined) return rejected('csv', `${fileName} has no dead-letter rows.`);
  if (dataRows.length > MAX_RECORDS) return rejected('csv', `${fileName} has ${dataRows.length} rows; the limit is ${MAX_RECORDS}.`);

  const column = (name: string) => header.indexOf(name);
  const records: DeadLetterRecord[] = [];
  const seen = new Map<string, Locator>();
  let skipped = 0;
  for (const row of dataRows) {
    const where = csvLocator(row.line);
    try {
      if (row.problem) throw new RowProblem(row.problem);
      if (row.cells.length !== header.length) throw new RowProblem(`expected ${header.length} fields, found ${row.cells.length}.`);
      const cell = (name: string) => row.cells[column(name)] ?? '';
      const id = cell('id').trim();
      const type = cell('type').trim();
      const field = (name: string, label = name) => ({ label, key: name });
      if (!id) throw new RowProblem('expected a non-empty value.', field('id'));
      if (id.length > MAX_EVENT_ID_LENGTH) throw new RowProblem(`expected at most ${MAX_EVENT_ID_LENGTH} characters, found ${id.length}.`, field('id'));
      if (!type) throw new RowProblem('expected a non-empty value.', field('type'));
      const rawCount = cell('retry_count').trim();
      if (!/^\d+$/.test(rawCount) || !Number.isSafeInteger(Number(rawCount))) {
        throw new RowProblem(`expected a whole number of 0 or more, found "${rawCount}".`, field('retry_count'));
      }
      const record: DeadLetterRecord = { id, type, payload: readPayload(cell('payload'), field('payload')), retryCount: Number(rawCount), lastError: cell('last_error').trim() };
      if (column('created_at') >= 0 && cell('created_at').trim() !== '') {
        const created = cell('created_at').trim();
        if (!isDateText(created)) throw new RowProblem(`expected a date such as 2026-03-01T10:00:00Z, found "${created}".`, field('created_at'));
        record.createdAt = created;
      }
      if (column('aggregate_id') >= 0 && cell('aggregate_id').trim() !== '') record.aggregateId = cell('aggregate_id').trim();
      const first = seen.get(id);
      if (first) throw new DuplicateId(id, first);
      seen.set(id, where);
      records.push(record);
    } catch (problem) {
      issues.push(toIssue(fileName, where, problem));
      skipped += 1;
    }
  }
  const unread = unclosedLine === undefined ? 0 : 1;
  issues.sort((a, b) => (a.scope === b.scope ? a.position - b.position : a.scope === 'file' ? -1 : 1));
  return { format: 'csv', records, issues, totalRows: dataRows.length + unread, skipped: skipped + unread, ignoredColumns };
}

interface CsvRow {
  cells: string[];
  /** The line the row starts on, counting line breaks inside quoted fields. */
  line: number;
  /** Set when the row's quoting is broken, for example text after a closing quote. */
  problem?: string;
}

/** RFC 4180 style: commas, double-quoted fields, "" as an escaped quote, CRLF, LF or CR rows. */
function tokenizeCsv(text: string): { rows: CsvRow[]; unclosedLine?: number } {
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let problem: string | undefined;
  let line = 1;
  let rowLine = 1;
  let quoteStartLine = 1;
  const endRow = () => {
    cells.push(field);
    rows.push({ cells, line: rowLine, ...(problem ? { problem } : {}) });
    cells = [];
    field = '';
    closed = false;
    problem = undefined;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        if (ch === '\n') line += 1;
        field += ch;
      }
      continue;
    }
    if (ch === ',') {
      cells.push(field);
      field = '';
      closed = false;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      endRow();
      line += 1;
      rowLine = line;
    } else if (ch === '"' && field === '' && !closed) {
      quoted = true;
      quoteStartLine = line;
    } else {
      if (closed) problem ??= 'unexpected text after the closing quote of a field.';
      field += ch;
    }
  }
  if (quoted) return { rows, unclosedLine: quoteStartLine };
  if (field !== '' || cells.length > 0 || closed) endRow();
  return { rows };
}

function isDateText(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(Date.parse(value));
}

function readPayload(raw: string, field: { label: string; key: string }): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Text that starts like JSON is most likely JSON that was cut off or mis-quoted, not a plain message.
    if (/^[{["]/.test(trimmed)) {
      throw new RowProblem(`expected valid JSON because the text starts with ${trimmed[0]}, but it does not parse. Quote the field and double any quotation marks inside it.`, field);
    }
    return trimmed;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick(item: Record<string, unknown>, field: FieldName): unknown {
  for (const name of FIELD_ALIASES[field]) {
    if (name in item) return item[name];
  }
  return undefined;
}

/** The field name as the file spells it, for the JSON path of a problem. */
function problemFor(field: FieldName, item: Record<string, unknown>, detail: string, label?: string): RowProblem {
  const key = FIELD_ALIASES[field].find((name) => name in item) ?? FIELD_ALIASES[field][0];
  return new RowProblem(detail, { label: label ?? key, key });
}

function requireText(item: Record<string, unknown>, field: 'id' | 'type'): string {
  const value = pick(item, field);
  if (typeof value !== 'string' || value.trim() === '') {
    throw problemFor(field, item, 'expected a non-empty string.', FIELD_ALIASES[field].join(' or '));
  }
  const text = value.trim();
  if (field === 'id' && text.length > MAX_EVENT_ID_LENGTH) {
    throw problemFor(field, item, `expected at most ${MAX_EVENT_ID_LENGTH} characters, found ${text.length}.`);
  }
  return text;
}

function requireCount(item: Record<string, unknown>): number {
  const value = pick(item, 'retryCount');
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw problemFor('retryCount', item, `expected a whole number of 0 or more, found ${JSON.stringify(value) ?? 'nothing'}.`, 'retry_count');
  }
  return value;
}

function optionalError(item: Record<string, unknown>): string {
  const value = pick(item, 'lastError');
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw problemFor('lastError', item, `expected text or null, found ${typeof value}.`, 'last_error');
  }
  return value.trim();
}

function readDate(value: unknown, field: 'createdAt', item: Record<string, unknown>): string {
  if (typeof value !== 'string' || !isDateText(value.trim())) {
    throw problemFor(field, item, `expected a date such as 2026-03-01T10:00:00Z, found ${JSON.stringify(value)}.`);
  }
  return value.trim();
}

/** Reads a file whole: the first problem rejects it. Used where a partial import would hide a mistake. */
export function parseDeadLetterFile(fileName: string, text: string): DeadLetterRecord[] {
  const result = readFile(fileName, text);
  const first =
    result.issues.find((issue) => issue.scope === 'file') ??
    result.issues.find((issue) => !issue.duplicate) ??
    result.issues[0];
  if (first) throw new DeadLetterParseError(first.legacy);
  return result.records;
}

export interface ImportReport {
  fileName: string;
  format: 'csv' | 'json';
  /** The rows that passed every check. */
  records: DeadLetterRecord[];
  /** Rows or items in the file, including the skipped ones. */
  totalRows: number;
  /** Rows or items left out because of a problem. */
  skipped: number;
  /** The first problems, in file order. */
  issues: ImportIssue[];
  /** How many problems are not listed in `issues`. */
  issuesHidden: number;
  /** CSV columns the file has that the importer does not read. */
  ignoredColumns: string[];
}

/**
 * Reads a file and keeps the good rows. A minority of bad rows is skipped and reported; if half
 * or more of the rows are bad, the file is rejected, since it is probably not a dead-letter file.
 */
export function importDeadLetterFile(fileName: string, text: string): ImportReport {
  const result = readFile(fileName, text);
  const wholeFile = result.issues.find((issue) => issue.scope === 'file' && !issue.partial);
  if (wholeFile) throw new DeadLetterParseError(wholeFile.text, result.issues);
  if (result.records.length === 0) {
    throw new DeadLetterParseError(`${fileName}: none of its ${result.totalRows} rows can be read, so nothing was imported.`, result.issues.slice(0, MAX_REPORTED_ISSUES));
  }
  if (result.skipped * 2 >= result.totalRows) {
    throw new DeadLetterParseError(
      `${fileName}: ${result.skipped} of ${result.totalRows} rows have problems, which is half or more, so nothing was imported. Check that this is a dead-letter file.`,
      result.issues.slice(0, MAX_REPORTED_ISSUES),
    );
  }
  return {
    fileName,
    format: result.format,
    records: result.records,
    totalRows: result.totalRows,
    skipped: result.skipped,
    issues: result.issues.slice(0, MAX_REPORTED_ISSUES),
    issuesHidden: Math.max(0, result.issues.length - MAX_REPORTED_ISSUES),
    ignoredColumns: result.ignoredColumns,
  };
}

export function fromOutboxEvents(events: OutboxEvent[]): DeadLetterRecord[] {
  return events
    .filter((event) => event.status === 'DEAD_LETTER')
    .map((event) => ({
      id: event.id,
      type: event.eventType,
      payload: event.payload,
      retryCount: event.retryCount,
      lastError: (event.errorMessage ?? '').trim(),
    }));
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const PREFIXED_ID = /\b[a-z]+_[A-Za-z0-9-]*\d[A-Za-z0-9-]*\b/g;
// Hex ids mix digits and letters; an all-digit run is a number and is handled below.
const LONG_HEX = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi;
// Measured amounts (durations, sizes, percentages) and long numbers vary between
// otherwise identical failures. Short bare numbers such as an HTTP status are kept,
// so a 503 and a 504 stay in separate groups.
// Times: ISO dates and date-times, clock times, and epoch milliseconds are handled by LONG_NUMBER.
const TIMESTAMP = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b|\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{2,5})?\b/g;
const MEASURED = /\d+(?:\.\d+)?(?=\s?(?:ms|s|sec|seconds|kb|mb|bytes|%)(?![a-z]))/gi;
const LONG_NUMBER = /\b\d{4,}(?:\.\d+)?\b/g;

/** Replaces identifiers, times and measured values so "Timeout after 3012 ms" and "Timeout after 2999 ms" share a group. */
export function normalizeError(message: string): string {
  const text = message.trim();
  if (text === '') return NO_ERROR_KEY;
  return text
    .replace(TIMESTAMP, '<time>')
    .replace(IPV4, '<ip>')
    .replace(UUID, '<id>')
    .replace(PREFIXED_ID, '<id>')
    .replace(LONG_HEX, '<id>')
    .replace(MEASURED, '<n>')
    .replace(LONG_NUMBER, '<n>')
    .replace(/\s+/g, ' ');
}

export type GroupBy = 'error' | 'type' | 'aggregate';

const MAX_EXAMPLES = 3;

/** Groups records by whatever `keyOf` returns, the largest group first and ties by label. */
export function groupRecordsBy(records: DeadLetterRecord[], keyOf: (record: DeadLetterRecord) => string): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup & { errorKeys: Set<string> }>();
  for (const record of records) {
    const key = keyOf(record);
    let group = groups.get(key);
    if (!group) {
      group = { key, sample: record.lastError, examples: [], errorKinds: 0, records: [], types: [], minAttempts: record.retryCount, maxAttempts: record.retryCount, errorKeys: new Set() };
      groups.set(key, group);
    }
    group.records.push(record);
    if (!group.types.includes(record.type)) group.types.push(record.type);
    group.errorKeys.add(normalizeError(record.lastError));
    if (group.examples.length < MAX_EXAMPLES && !group.examples.includes(record.lastError)) group.examples.push(record.lastError);
    group.minAttempts = Math.min(group.minAttempts, record.retryCount);
    group.maxAttempts = Math.max(group.maxAttempts, record.retryCount);
  }
  return [...groups.values()]
    .map(({ errorKeys, ...group }) => ({ ...group, errorKinds: errorKeys.size, types: [...group.types].sort() }))
    .sort((a, b) => b.records.length - a.records.length || a.key.localeCompare(b.key));
}

export function groupByError(records: DeadLetterRecord[]): ErrorGroup[] {
  return groupRecordsBy(records, (record) => normalizeError(record.lastError));
}

/** Groups by normalized error, by event type or by aggregate id. */
export function groupRecords(records: DeadLetterRecord[], by: GroupBy): ErrorGroup[] {
  if (by === 'error') return groupByError(records);
  if (by === 'type') return groupRecordsBy(records, (record) => record.type);
  return groupRecordsBy(records, (record) => record.aggregateId ?? NO_AGGREGATE_KEY);
}

export interface RecordFilter {
  /** Words that must all appear in the id, type, aggregate id, error or payload, in any case. */
  search?: string;
  /** Only this event type. */
  type?: string;
}

/** Lowercase text one record is searched in. */
export function searchText(record: DeadLetterRecord): string {
  const payload = record.payload === null || record.payload === undefined ? '' : typeof record.payload === 'string' ? record.payload : JSON.stringify(record.payload);
  return [record.id, record.type, record.aggregateId ?? '', record.lastError, payload].join('\n').toLowerCase();
}

export function filterRecords(records: DeadLetterRecord[], filter: RecordFilter, searchTexts?: Map<DeadLetterRecord, string>): DeadLetterRecord[] {
  const words = (filter.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0 && !filter.type) return records;
  return records.filter((record) => {
    if (filter.type && record.type !== filter.type) return false;
    if (words.length === 0) return true;
    const text = searchTexts?.get(record) ?? searchText(record);
    return words.every((word) => text.includes(word));
  });
}

/** A JSON array of event ids, in the order the groups list them. */
export function toReplayJson(records: DeadLetterRecord[]): string {
  return `${JSON.stringify(records.map((record) => record.id), null, 2)}\n`;
}

/** The records as a JSON array in the shape the importer reads, so the list can be loaded again or handed to a script. */
export function toReplayEventsJson(records: DeadLetterRecord[]): string {
  const rows = records.map((record) => ({
    id: record.id,
    type: record.type,
    payload: record.payload ?? null,
    retry_count: record.retryCount,
    last_error: record.lastError,
    ...(record.createdAt !== undefined ? { created_at: record.createdAt } : {}),
    ...(record.aggregateId !== undefined ? { aggregate_id: record.aggregateId } : {}),
  }));
  return `${JSON.stringify(rows, null, 2)}\n`;
}

/** A payload cell. A text payload that would be read back as something else (JSON, or with outer spaces) is written as a JSON string. */
function payloadCell(payload: unknown): string {
  if (payload === null || payload === undefined) return '';
  if (typeof payload !== 'string') return JSON.stringify(payload);
  const trimmed = payload.trim();
  let readsAsJson = true;
  try {
    JSON.parse(trimmed);
  } catch {
    readsAsJson = false;
  }
  return readsAsJson || trimmed !== payload || trimmed === '' || /^[{["]/.test(trimmed) ? JSON.stringify(payload) : payload;
}

/** The same columns the importer reads, plus created_at and aggregate_id when any record has them. */
export function toReplayCsv(records: DeadLetterRecord[]): string {
  const withDate = records.some((record) => record.createdAt !== undefined);
  const withAggregate = records.some((record) => record.aggregateId !== undefined);
  const columns: string[] = [...CSV_COLUMNS, ...(withDate ? ['created_at'] : []), ...(withAggregate ? ['aggregate_id'] : [])];
  const lines = [columns.join(',')];
  for (const record of records) {
    const cells = [record.id, record.type, payloadCell(record.payload), String(record.retryCount), record.lastError];
    if (withDate) cells.push(record.createdAt ?? '');
    if (withAggregate) cells.push(record.aggregateId ?? '');
    lines.push(cells.map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) || value !== value.trim() ? `"${value.replace(/"/g, '""')}"` : value;
}

export interface ReplayOutcome {
  retried: string[];
  skipped: string[];
}

/** A failed batch, carrying what the earlier batches already replayed. */
export class ReplayBatchError extends Error {
  constructor(
    message: string,
    readonly partial: ReplayOutcome,
  ) {
    super(message);
    this.name = 'ReplayBatchError';
  }
}

/**
 * Sends ids to `send` in batches no larger than `batchSize`, one batch at a time, and
 * merges the results. Duplicate ids are sent once. A failed batch stops the run with a
 * ReplayBatchError, so the caller can report what was already replayed.
 */
export async function replayInBatches(
  ids: string[],
  batchSize: number,
  send: (batch: string[]) => Promise<ReplayOutcome>,
): Promise<ReplayOutcome> {
  const unique = [...new Set(ids)];
  const done: ReplayOutcome = { retried: [], skipped: [] };
  for (let start = 0; start < unique.length; start += batchSize) {
    try {
      const result = await send(unique.slice(start, start + batchSize));
      done.retried.push(...result.retried);
      done.skipped.push(...result.skipped);
    } catch (err) {
      throw new ReplayBatchError(err instanceof Error ? err.message : 'the request failed', done);
    }
  }
  return done;
}
