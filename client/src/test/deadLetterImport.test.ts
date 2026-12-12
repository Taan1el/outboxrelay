import { describe, it, expect } from 'vitest';
import {
  DeadLetterParseError,
  MAX_FILE_BYTES,
  MAX_RECORDS,
  NO_AGGREGATE_KEY,
  NO_ERROR_KEY,
  fileSizeProblem,
  filterRecords,
  groupRecords,
  importDeadLetterFile,
  normalizeError,
  parseDeadLetterFile,
  toReplayCsv,
  toReplayEventsJson,
  type DeadLetterRecord,
} from '../utils/deadLetters.js';

import mixedCsv from '../../../docs/samples/dead-letters-mixed.csv?raw';
import jsonArray from '../../../docs/samples/dead-letters.json?raw';
import malformedCsv from '../../../docs/samples/dead-letters-malformed.csv?raw';

const HEADER = 'id,type,payload,retry_count,last_error';

function rejection(fileName: string, text: string): DeadLetterParseError {
  try {
    importDeadLetterFile(fileName, text);
  } catch (err) {
    expect(err).toBeInstanceOf(DeadLetterParseError);
    return err as DeadLetterParseError;
  }
  throw new Error('expected the file to be rejected');
}

describe('CSV reading', () => {
  it('reads the mixed sample: quoted JSON payloads, commas, a payload that spans lines, and the optional columns', () => {
    const report = importDeadLetterFile('dead-letters-mixed.csv', mixedCsv);
    expect(report.skipped).toBe(0);
    expect(report.records).toHaveLength(26);
    expect(report.records[0]).toEqual({
      id: 'evt_1001',
      type: 'ORDER_CONFIRMED',
      payload: { orderId: 'ord_2001', customerId: 'cust_300', totalEur: 40 },
      retryCount: 3,
      lastError: 'Broker timeout after 3012 ms (ETIMEDOUT)',
      createdAt: '2026-11-03T09:10:00Z',
      aggregateId: 'ord_2001',
    });
    const spanning = report.records.find((record) => record.id === 'evt_1010');
    expect(spanning?.payload).toMatchObject({ orderId: 'ord_2102', items: [{ name: 'Desk lamp', quantity: 2 }, expect.anything()] });
    const comma = report.records.find((record) => record.id === 'evt_1022');
    expect(comma?.lastError).toBe('HTTP 429 from broker, retry after 30 s');
    expect(report.records.find((record) => record.id === 'evt_1026')?.lastError).toBe('');
  });

  it('keeps embedded commas, quotes and line breaks in a quoted payload', () => {
    const text = `${HEADER}\nevt_1,T,"{\n  ""a"": ""x, y"",\n  ""b"": 2\n}",1,"said ""no"", twice\nreally"\n`;
    const [record] = parseDeadLetterFile('d.csv', text);
    expect(record.payload).toEqual({ a: 'x, y', b: 2 });
    expect(record.lastError).toBe('said "no", twice\nreally');
  });

  it('reads a byte order mark, CRLF rows, CR rows and a missing final newline', () => {
    const crlf = `﻿${HEADER}\r\nevt_1,T,,1,a\r\nevt_2,T,,2,b`;
    expect(parseDeadLetterFile('d.csv', crlf).map((record) => record.id)).toEqual(['evt_1', 'evt_2']);
    const cr = `${HEADER}\revt_1,T,,1,a\revt_2,T,,2,b\r`;
    expect(parseDeadLetterFile('d.csv', cr).map((record) => record.id)).toEqual(['evt_1', 'evt_2']);
  });

  it('reads quoted CRLF inside a field as part of the value', () => {
    const text = `${HEADER}\r\nevt_1,T,"{""a"":1}",1,"first\r\nsecond"\r\n`;
    expect(parseDeadLetterFile('d.csv', text)[0].lastError).toBe('first\r\nsecond');
  });

  it('reports the real line of a bad row when an earlier quoted field spans lines', () => {
    const text = [HEADER, 'evt_1,T,"{', '  ""a"": 1', '}",1,first', 'evt_2,T,,-1,second', 'evt_3,T,,1,third'].join('\n');
    const report = importDeadLetterFile('d.csv', text);
    expect(report.records.map((record) => record.id)).toEqual(['evt_1', 'evt_3']);
    expect(report.issues.map((issue) => issue.text)).toEqual(['line 5, retry_count: expected a whole number of 0 or more, found "-1".']);
    expect(() => parseDeadLetterFile('d.csv', text)).toThrow('d.csv, row 5, retry_count: expected a whole number of 0 or more, found "-1".');
  });

  it('ignores blank lines without shifting later line numbers', () => {
    const text = [HEADER, 'evt_1,T,,1,a', '', '', 'evt_2,T,,x,b'].join('\n');
    expect(importDeadLetterFile('d.csv', text + '\nevt_3,T,,1,c').issues[0].text).toMatch(/^line 5, retry_count/);
  });

  it('rejects text after a closing quote instead of gluing it onto the field', () => {
    const text = `${HEADER}\nevt_1,T,,1,"quoted"tail\nevt_2,T,,1,fine\nevt_3,T,,1,fine`;
    expect(importDeadLetterFile('d.csv', text).issues[0].text).toBe('line 2: unexpected text after the closing quote of a field.');
    expect(() => parseDeadLetterFile('d.csv', text)).toThrow('d.csv, row 2: unexpected text after the closing quote of a field.');
  });

  it('rejects a payload that starts like JSON but does not parse, and keeps plain text payloads', () => {
    const text = `${HEADER}\nevt_1,T,{oops,1,a\nevt_2,T,plain text,1,b\nevt_3,T,42,1,c\nevt_4,T,,1,d`;
    const report = importDeadLetterFile('d.csv', text);
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0].text).toMatch(/^line 2, payload: expected valid JSON because the text starts with \{/);
    expect(report.records.map((record) => record.payload)).toEqual(['plain text', 42, null]);
  });

  it('accepts optional columns in any order and reports columns it does not read', () => {
    const text = 'aggregate_id,last_error,extra,retry_count,payload,type,id,created_at\nord_1,Timeout,x,2,,T,evt_1,2026-03-01T10:00:00Z\n';
    const report = importDeadLetterFile('d.csv', text);
    expect(report.records[0]).toEqual({ id: 'evt_1', type: 'T', payload: null, retryCount: 2, lastError: 'Timeout', createdAt: '2026-03-01T10:00:00Z', aggregateId: 'ord_1' });
    expect(report.ignoredColumns).toEqual(['extra']);
  });

  it('rejects a repeated column, a long id and a created_at that is not a date', () => {
    expect(rejection('d.csv', `${HEADER},id\nevt_1,T,,1,a,evt_1`).message).toBe('d.csv, line 1: the column id appears more than once.');
    const rows = [`${HEADER},created_at`, `${'x'.repeat(101)},T,,1,a,`, 'evt_2,T,,1,a,2026-03-01', 'evt_3,T,,1,a,soon', 'evt_4,T,,1,a,2026-03-01T10:00:00Z', 'evt_5,T,,1,a,', 'evt_6,T,,1,a,'].join('\n');
    const report = importDeadLetterFile('d.csv', rows);
    expect(report.records.map((record) => record.id)).toEqual(['evt_2', 'evt_4', 'evt_5', 'evt_6']);
    expect(report.issues.map((issue) => issue.text)).toEqual([
      'line 2, id: expected at most 100 characters, found 101.',
      'line 4, created_at: expected a date such as 2026-03-01T10:00:00Z, found "soon".',
    ]);
  });

  it('keeps the strict reader failing on the first problem in file order, with file level problems first', () => {
    const text = `${HEADER}\nevt_1,T,,x,a\nevt_2,T,"{oops,3,b\n`;
    expect(() => parseDeadLetterFile('d.csv', text)).toThrow('d.csv, line 3: a quoted field is never closed.');
  });
});

describe('JSON reading', () => {
  it('reads the JSON sample with snake case fields and the optional ones', () => {
    const report = importDeadLetterFile('dead-letters.json', jsonArray);
    expect(report.records).toHaveLength(9);
    expect(report.records[0]).toMatchObject({ id: 'evt_1001', retryCount: 3, aggregateId: 'ord_2001', createdAt: '2026-11-03T09:10:00Z' });
  });

  it('reads API field names: eventType, retryCount, errorMessage, aggregateId and createdAt', () => {
    const text = JSON.stringify({ success: true, data: [{ id: 'e1', eventType: 'T', payload: { a: 1 }, retryCount: 2, errorMessage: 'x', aggregateId: 'ord_1', createdAt: '2026-03-01T10:00:00.000Z', status: 'DEAD_LETTER' }] });
    expect(importDeadLetterFile('export.json', text).records).toEqual([
      { id: 'e1', type: 'T', payload: { a: 1 }, retryCount: 2, lastError: 'x', createdAt: '2026-03-01T10:00:00.000Z', aggregateId: 'ord_1' },
    ]);
  });

  it('names the JSON path and key of every bad item and skips only those items', () => {
    const items = [
      { id: 'a', type: 'T', retry_count: 1 },
      { id: 'b', retry_count: 1 },
      { id: 'c', type: 'T', retryCount: 1.5 },
      { id: 'd', type: 'T', retry_count: 1, last_error: 7 },
      { id: 'e', type: 'T', retry_count: 1, created_at: 'soon' },
      { id: 'f', type: 'T', retry_count: 1, aggregate_id: 5 },
      7,
      { id: 'a', type: 'T', retry_count: 1 },
      { id: 'g', type: 'T', retry_count: 0 },
      { id: 'h', type: 'T', retry_count: 0 },
      { id: 'i', type: 'T', retry_count: 0 },
      { id: 'j', type: 'T', retry_count: 0 },
      { id: 'k', type: 'T', retry_count: 0 },
      { id: 'l', type: 'T', retry_count: 0 },
      { id: 'm', type: 'T', retry_count: 0 },
      { id: 'n', type: 'T', retry_count: 0 },
      { id: 'o', type: 'T', retry_count: 0 },
    ];
    const report = importDeadLetterFile('d.json', JSON.stringify(items));
    expect(report.records.map((record) => record.id)).toEqual(['a', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o']);
    expect(report.issues.map((issue) => issue.text)).toEqual([
      '$[1].type: expected a non-empty string.',
      '$[2].retryCount: expected a whole number of 0 or more, found 1.5.',
      '$[3].last_error: expected text or null, found number.',
      '$[4].created_at: expected a date such as 2026-03-01T10:00:00Z, found "soon".',
      '$[5].aggregate_id: expected text or null, found number.',
      '$[6]: expected an object.',
      '$[7]: id already appears at $[0].',
    ]);
  });

  it('says where invalid JSON broke', () => {
    const error = rejection('d.json', '[\n  {"id": "a",\n  "type": }\n]');
    expect(error.message).toMatch(/^d\.json is not valid JSON: /);
    expect(error.message.length).toBeLessThan(260);
  });
});

describe('minority and majority of bad rows', () => {
  it('skips the bad rows of the malformed sample and lists each with its line', () => {
    const report = importDeadLetterFile('dead-letters-malformed.csv', malformedCsv);
    expect(report.totalRows).toBe(14);
    expect(report.skipped).toBe(5);
    expect(report.records).toHaveLength(9);
    expect(report.issues.map((issue) => issue.text)).toEqual([
      'line 5, retry_count: expected a whole number of 0 or more, found "three".',
      'line 8: expected 7 fields, found 6.',
      expect.stringMatching(/^line 11, payload: expected valid JSON because the text starts with \{/),
      'line 14: id already appears at line 3.',
      'line 15, created_at: expected a date such as 2026-03-01T10:00:00Z, found "yesterday".',
    ]);
  });

  it('rejects the file when half or more of its rows are bad', () => {
    const text = [HEADER, 'evt_1,T,,1,a', 'evt_2,T,,x,b', 'evt_3,T,,1,c', 'evt_4,T,,y,d'].join('\n');
    const error = rejection('half.csv', text);
    expect(error.message).toBe('half.csv: 2 of 4 rows have problems, which is half or more, so nothing was imported. Check that this is a dead-letter file.');
    expect(error.issues.map((issue) => issue.text)).toEqual([
      'line 3, retry_count: expected a whole number of 0 or more, found "x".',
      'line 5, retry_count: expected a whole number of 0 or more, found "y".',
    ]);
    expect(rejection('none.csv', `${HEADER}\nevt_1,T,,x,a`).message).toBe('none.csv: none of its 1 rows can be read, so nothing was imported.');
  });

  it('reads the rows before an unclosed quote and reports that the rest was not read', () => {
    const text = [HEADER, 'evt_1,T,,1,a', 'evt_2,T,,1,b', 'evt_3,T,,1,c', 'evt_4,T,"{oops,1,d'].join('\n');
    const report = importDeadLetterFile('d.csv', text);
    expect(report.records).toHaveLength(3);
    expect(report.skipped).toBe(1);
    expect(report.issues[0].text).toBe('line 5: a quoted field is never closed, so the rest of the file was not read.');
  });

  it('rejects whole files that cannot be read at all, with a specific message', () => {
    expect(rejection('e.csv', '﻿ \n').message).toBe('e.csv is empty.');
    expect(rejection('e.csv', `${HEADER}\n`).message).toBe('e.csv has no dead-letter rows.');
    expect(rejection('e.csv', 'id,type\nevt_1,T').message).toBe('e.csv, line 1: missing columns payload, retry_count, last_error. Expected id,type,payload,retry_count,last_error.');
    expect(rejection('e.json', '{"id":"a"}').message).toBe('e.json: expected a JSON array of events at the top level.');
    const many = Array.from({ length: MAX_RECORDS + 1 }, (_, i) => `evt_${i},T,,1,a`).join('\n');
    expect(rejection('big.csv', `${HEADER}\n${many}`).message).toBe(`big.csv has ${MAX_RECORDS + 1} rows; the limit is ${MAX_RECORDS}.`);
  });

  it('names the size limit with the file size', () => {
    expect(fileSizeProblem('ok.csv', MAX_FILE_BYTES)).toBeNull();
    expect(fileSizeProblem('huge.csv', 6 * 1024 * 1024)).toBe('huge.csv is 6.0 MB; the limit is 5 MB. Split the file or remove rows you do not need.');
    expect(fileSizeProblem('edge.csv', MAX_FILE_BYTES + 1)).toBe('edge.csv is 5,242,881 bytes; the limit is 5 MB. Split the file or remove rows you do not need.');
  });
});

describe('error normalization', () => {
  it('strips timestamps, addresses, identifiers and measured numbers', () => {
    expect(normalizeError('HTTP 503 from broker at 2026-11-03T09:05:22Z')).toBe('HTTP 503 from broker at <time>');
    expect(normalizeError('HTTP 503 from broker at 2026-11-04T10:59:01.250+02:00')).toBe('HTTP 503 from broker at <time>');
    expect(normalizeError('Failed on 2026-11-03 at 09:05:22')).toBe('Failed on <time> at <time>');
    expect(normalizeError('Connection refused by 10.0.4.17:5672 (ECONNREFUSED)')).toBe('Connection refused by <ip> (ECONNREFUSED)');
    expect(normalizeError('Consumer rejected event ord_2001: schema validation failed')).toBe('Consumer rejected event <id>: schema validation failed');
    expect(normalizeError('Broker timeout after 3012 ms (ETIMEDOUT)')).toBe('Broker timeout after <n> ms (ETIMEDOUT)');
    expect(normalizeError('Offset 1699999999123 is behind')).toBe('Offset <n> is behind');
  });

  it('keeps short status codes so a 503 and a 504 stay apart', () => {
    expect(normalizeError('HTTP 503 from broker')).not.toBe(normalizeError('HTTP 504 from broker'));
  });
});

describe('grouping and filtering the mixed sample', () => {
  const records = importDeadLetterFile('dead-letters-mixed.csv', mixedCsv).records;

  it('groups by normalized error, largest first, and keeps raw examples', () => {
    const groups = groupRecords(records, 'error');
    expect(groups.map((group) => [group.key, group.records.length])).toEqual([
      ['Broker timeout after <n> ms (ETIMEDOUT)', 8],
      ['Connection refused by <ip> (ECONNREFUSED)', 5],
      ['Consumer rejected event <id>: schema validation failed at $.items[0].quantity', 4],
      ['HTTP 503 from broker at <time>', 4],
      ['HTTP 429 from broker, retry after <n> s', 2],
      ['Payload of <n> bytes exceeds the <n> byte limit', 2],
      [NO_ERROR_KEY, 1],
    ]);
    expect(groups[0].examples).toEqual(['Broker timeout after 3012 ms (ETIMEDOUT)', 'Broker timeout after 2990 ms (ETIMEDOUT)', 'Broker timeout after 3105 ms (ETIMEDOUT)']);
    expect(groups[0].errorKinds).toBe(1);
  });

  it('groups by event type and by aggregate, with the number of different errors in each', () => {
    const byType = groupRecords(records, 'type');
    expect(byType.reduce((sum, group) => sum + group.records.length, 0)).toBe(26);
    expect(byType[0].key).toBe('ORDER_CREATED');
    expect(byType[0].errorKinds).toBeGreaterThan(1);
    const byAggregate = groupRecords(records, 'aggregate');
    expect(byAggregate[0]).toMatchObject({ key: 'ord_2001' });
    expect(byAggregate[0].records.map((record) => record.type).sort()).toEqual(['ORDER_CANCELLED', 'ORDER_CONFIRMED', 'ORDER_CONFIRMED']);
    expect(groupRecords([{ id: 'a', type: 'T', payload: null, retryCount: 1, lastError: '' }], 'aggregate')[0].key).toBe(NO_AGGREGATE_KEY);
  });

  it('filters by event type and searches every word in id, type, aggregate, error and payload', () => {
    expect(filterRecords(records, { type: 'PAYMENT_CAPTURED' })).toHaveLength(5);
    expect(filterRecords(records, { search: 'ECONNREFUSED' })).toHaveLength(5);
    expect(filterRecords(records, { search: 'ord_2001 cancelled' }).map((record) => record.id)).toEqual(['evt_1026']);
    expect(filterRecords(records, { search: 'desk lamp' }).length).toBe(5);
    expect(filterRecords(records, { search: 'nothing like this' })).toEqual([]);
    expect(filterRecords(records, { search: '  ' })).toBe(records);
  });
});

describe('replay exports', () => {
  const records = importDeadLetterFile('dead-letters-mixed.csv', mixedCsv).records;

  it('writes a JSON array in the import shape that reads back unchanged', () => {
    const written = toReplayEventsJson(records);
    expect(Object.keys(JSON.parse(written)[0])).toEqual(['id', 'type', 'payload', 'retry_count', 'last_error', 'created_at', 'aggregate_id']);
    expect(importDeadLetterFile('replay.json', written).records).toEqual(records);
  });

  it('writes CSV with the import columns that reads back unchanged, payloads and errors included', () => {
    const written = toReplayCsv(records);
    expect(written.split('\r\n')[0]).toBe('id,type,payload,retry_count,last_error,created_at,aggregate_id');
    expect(importDeadLetterFile('replay.csv', written).records).toEqual(records);
  });

  it('round trips payloads that would otherwise change: text that looks like JSON, numbers, spaces, quotes and line breaks', () => {
    const awkward: DeadLetterRecord[] = [
      { id: 'a', type: 'T', payload: '123', retryCount: 0, lastError: 'x' },
      { id: 'b', type: 'T', payload: '{"not":"parsed"}', retryCount: 1, lastError: 'a, b' },
      { id: 'c', type: 'T', payload: '  padded  ', retryCount: 2, lastError: 'line one\nline two' },
      { id: 'd', type: 'T', payload: 'He said "hi", then left', retryCount: 3, lastError: 'tab\there' },
      { id: 'e', type: 'T', payload: 'true', retryCount: 4, lastError: '' },
      { id: 'f', type: 'T', payload: [1, { a: 'ü' }], retryCount: 5, lastError: 'ü ß 日本' },
      { id: 'g', type: 'T', payload: null, retryCount: 6, lastError: 'plain' },
      { id: 'h', type: 'T', payload: '[retry] later', retryCount: 7, lastError: 'plain' },
      { id: 'i', type: 'T', payload: '', retryCount: 8, lastError: 'plain' },
    ];
    expect(importDeadLetterFile('r.csv', toReplayCsv(awkward)).records).toEqual(awkward);
    expect(importDeadLetterFile('r.json', toReplayEventsJson(awkward)).records).toEqual(awkward);
  });

  it('leaves out the optional columns when no record has them, as the earlier export did', () => {
    const plain: DeadLetterRecord[] = [{ id: 'a', type: 'T', payload: null, retryCount: 1, lastError: 'x' }];
    expect(toReplayCsv(plain).split('\r\n')[0]).toBe(HEADER);
    expect(Object.keys(JSON.parse(toReplayEventsJson(plain))[0])).toEqual(['id', 'type', 'payload', 'retry_count', 'last_error']);
  });
});
