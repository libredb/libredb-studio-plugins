/**
 * The functions this package sends. Harper answers a call of a function it does not know with the argument, so
 * `nosuch(1)` is 1 and a slip of the pen looks like a result. A name off this list is refused before it is sent.
 */

/** The functions Harper's documentation lists but for DATEDIFF, and eight more that it registers, in lower case. */
export const FUNCTIONS: ReadonlySet<string> = new Set(
  `
abs array avg cast ceil coalesce concat concat_ws convert count current_date current_time current_timestamp date
date_add date_diff date_format date_sub day dayofweek distinct_array exp extract floor geoarea geocircle
geocontains geoconvert geocrosses geodifference geodistance geoequal geolength geonear get_server_time getdate
group_concat hour if ifnull iif instr len length lower mad max mean median min minute mode month now nullif offset_utc
prod random regexp_like replace round search_json second sqrt substring sum trim upper year
`
    .trim()
    .split(/\s+/),
);

/** The words of Harper's SQL that stand before a bracket and are no function there, in any other place. */
export const BEFORE_BRACKET: ReadonlySet<string> = new Set(
  "all and any between by case distinct else having in like not on or regexp select then top using when where".split(
    " ",
  ),
);
