import { isStorableDate, storableDate } from '../contract/common';

/** One definition, in the contract (ingest bodies use it); re-exported for server code. */
export { isStorableDate, storableDate as storableDateSchema };

/** The ISO time string as a Date Postgres can take, or null. */
export function parseStorableTime(raw: string): Date | null {
  const d = new Date(raw);
  return isStorableDate(d) ? d : null;
}
