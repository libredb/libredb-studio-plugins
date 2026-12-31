/**
 * Google's serial numbers as dates and times: whole days since 1899-12-30, and the part of a day behind the point. A
 * sheet stores no time zone, so none is added, and the calendar is counted here and never by the machine's own zone.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** Days from 0000-03-01 to 1899-12-30, day 0 of a sheet. */
const EPOCH_DAYS = 693_899;
const DAYS_OF_400_YEARS = 146_097;
/** The first day of the year 1 and the last one of 9999, as serial numbers. */
const FIRST_DAY = -693_593;
const LAST_DAY = 2_958_465;

const digits = (value: number, width: number): string => String(value).padStart(width, "0");

/** The date of a day, counted in years that begin in March, so that a leap day is a year's last. */
function dayText(serial: number): string {
  const day = serial + EPOCH_DAYS;
  const era = Math.floor(day / DAYS_OF_400_YEARS);
  const ofEra = day - era * DAYS_OF_400_YEARS;
  const yearOfEra = Math.floor(
    (ofEra - Math.floor(ofEra / 1_460) + Math.floor(ofEra / 36_524) - Math.floor(ofEra / 146_096)) / 365,
  );
  const ofYear = ofEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const fromMarch = Math.floor((5 * ofYear + 2) / 153);
  const dayOfMonth = ofYear - Math.floor((153 * fromMarch + 2) / 5) + 1;
  const month = fromMarch < 10 ? fromMarch + 3 : fromMarch - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  return `${digits(year, 4)}-${digits(month, 2)}-${digits(dayOfMonth, 2)}`;
}

/** Hours, minutes and seconds, and milliseconds where there are any. */
function clockText(ms: number): string {
  const [hours, minutes] = [Math.floor(ms / HOUR_MS), Math.floor((ms % HOUR_MS) / MINUTE_MS)];
  const [seconds, rest] = [Math.floor((ms % MINUTE_MS) / 1_000), ms % 1_000];
  return `${digits(hours, 2)}:${digits(minutes, 2)}:${digits(seconds, 2)}${rest === 0 ? "" : `.${digits(rest, 3)}`}`;
}

/**
 * A serial number as a date, with its time where it has one or `withTime` asks for it; undefined for one outside the
 * years 1 to 9999. It is rounded to the millisecond, and what the rounding carries goes into the day.
 */
export function dateText(serial: number, withTime: boolean): string | undefined {
  let day = Math.floor(serial);
  let ms = Math.round((serial - day) * DAY_MS);
  if (ms === DAY_MS) {
    day += 1;
    ms = 0;
  }
  if (day < FIRST_DAY || day > LAST_DAY) return undefined;
  return withTime || ms > 0 ? `${dayText(day)}T${clockText(ms)}` : dayText(day);
}

/** A serial number as a time that ran: 24 hours and more, and less than none, are written as such. */
export function timeText(serial: number): string | undefined {
  const ms = Math.round(Math.abs(serial) * DAY_MS);
  if (!Number.isSafeInteger(ms) || ms > (LAST_DAY + 1) * DAY_MS) return undefined;
  return `${serial < 0 && ms > 0 ? "-" : ""}${clockText(ms)}`;
}
