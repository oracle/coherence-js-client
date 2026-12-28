/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { ExplicitValue } from './pof-values'

function check (value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError('Invalid POF date or time component')
  }
}

/** Calendar day with a 1-based month. No instant or implicit time zone. */
export class PofDate extends ExplicitValue {
  readonly type = 'Date'

  constructor (readonly year: number, readonly month: number, readonly day: number) {
    super()
    check(year, -2147483648, 2147483647)
    check(month, 1, 12)
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    check(day, 1, [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1])
    Object.freeze(this)
  }
}

/** POF distinguishes local time, UTC and a signed hour with unsigned offset minutes. */
export type TimeZone = null | 'UTC' | { readonly hours: number, readonly minutes: number }

/** @internal Match PofHelper.checkTime, including an exact leap second. */
export function checkClock (hour: number, minute: number, second: number, nanos: number): void {
  check(hour, 0, 23)
  check(minute, 0, 59)
  check(second, 0, 60)
  check(nanos, 0, second === 60 ? 0 : 999999999)
}

/** Wall time. The default is an unspecified zone, distinct from explicit UTC. */
export class Time extends ExplicitValue {
  readonly type = 'Time'

  constructor (readonly hour: number, readonly minute: number, readonly second: number,
               readonly nanos = 0, readonly zone: TimeZone = null) {
    super()
    checkClock(hour, minute, second, nanos)
    if (zone !== null && zone !== 'UTC') {
      const { hours, minutes } = zone
      check(hours, -23, 23)
      check(minutes, 0, 59)
      this.zone = Object.freeze({ hours, minutes })
    }
    Object.freeze(this)
  }
}

/** POF date-time with full nanosecond precision and the original zone form. */
export class Timestamp extends ExplicitValue {
  readonly type = 'Timestamp'

  constructor (readonly date: PofDate, readonly time: Time) {
    super()
    if (!(date instanceof PofDate) || !(time instanceof Time)) {
      throw new TypeError('Expected a POF Date and Time')
    }
    Object.freeze(this)
  }

  /** Explicitly encode a JavaScript instant as UTC at millisecond precision. */
  static fromDate (instant: Date): Timestamp {
    return new Timestamp(
      new PofDate(instant.getUTCFullYear(), instant.getUTCMonth() + 1, instant.getUTCDate()),
      new Time(instant.getUTCHours(), instant.getUTCMinutes(), instant.getUTCSeconds(),
        instant.getUTCMilliseconds() * 1000000, 'UTC'))
  }
}
