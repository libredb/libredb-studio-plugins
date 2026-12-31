/** What the check on Google Cloud makes in each of the two databases, and what is said where it may be left there. */
export const TABLE = "libredb_live_t";
/** The table with a foreign key to the other one, so it is dropped first. */
export const OTHER = "libredb_live_r";
export const SEARCH_INDEX = "libredb_live_s";
export const INDEXES = ["libredb_live_i1", "libredb_live_i2"] as const;

export const LEFT = `Ended before everything was taken away. Look in both databases and drop by hand, in this order: the indexes ${SEARCH_INDEX}, ${INDEXES.join(" and ")}, then the tables ${OTHER} and ${TABLE}. A change of the schema may still go on, and sessions end by themselves after about an hour.`;
