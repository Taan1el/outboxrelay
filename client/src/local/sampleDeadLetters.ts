import sampleCsv from '../samples/dead-letters-mixed.csv?raw';
import { importDeadLetterFile, type DeadLetterRecord } from '../utils/deadLetters.js';

export const SAMPLE_FILE_NAME = 'dead-letters-mixed.csv';

/** The synthetic dead letters bundled with the app: one CSV, read by the same importer as a person's file. */
export function sampleDeadLetters(): DeadLetterRecord[] {
  return importDeadLetterFile(SAMPLE_FILE_NAME, sampleCsv).records;
}
