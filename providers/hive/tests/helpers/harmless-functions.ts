/**
 * The servers' own functions that read their arguments and the state of their own session, and nothing else. A function
 * that runs code, evaluates or compiles a text, reads or writes a file or a host, or starts work outside its query does
 * not belong here: read-only mode refuses it by name. Each was looked at in the server's own description (`DESCRIBE
 * FUNCTION EXTENDED`) or, for Impala, which has none, in the registry of its source. A function that a new release adds
 * is in neither place, so the list of that release fails until somebody has looked at it.
 */
export const HARMLESS_FUNCTIONS: ReadonlySet<string> = new Set(
  `
  ! != $sum0 % & * + - / < <= <=> <> = == > >= ^ abs acos acosh add_months adddate aes_decrypt aes_encrypt aggif
  aggregate and any any_value approx_count_distinct approx_distinct approx_percentile appx_median array array_agg
  array_append array_compact array_contains array_distinct array_except array_insert array_intersect array_join
  array_max array_min array_position array_prepend array_remove array_repeat array_size array_slice array_sort
  array_union arrays_overlap arrays_zip ascii asin asinh assert_true assert_true_oom atan atan2 atanh avg base64
  base64decode base64encode between bigint bin binary bit_and bit_count bit_get bit_length bit_or bit_xor bitand
  bitmap_bit_position bitmap_bucket_number bitmap_construct_agg bitmap_count bitmap_or_agg bitnot bitor bitxor
  bloom_filter bool_and bool_or boolean bround btrim bucket_number buildversion bytes cardinality
  cardinality_violation case cast cast_format casttobigint casttobinary casttoboolean casttochar casttodate
  casttodecimal casttodouble casttofloat casttoint casttosmallint casttostring casttotimestamp casttotinyint
  casttovarchar cbrt ceil ceiling char char_length character_length chr coalesce collect_list collect_set
  compute_bit_vector_fm compute_bit_vector_hll concat concat_ws contains context_ngrams conv convert_timezone
  coordinator corr cos cosh cot count count_if count_min_sketch countset covar_pop covar_samp crc32 create_union
  csc cume_dist curdate current_authorizer current_catalog current_database current_date current_groups
  current_schema current_session current_sid current_timestamp current_timezone current_user damerau_levenshtein
  date date_add date_cmp date_diff date_format date_from_unix_date date_part date_sub date_trunc dateadd datediff
  datepart datetime_legacy_hybrid_calendar day dayname dayofmonth dayofweek dayofyear days_add days_sub dceil
  decimal decode degrees dense_rank deserialize dexp dfloor distinctpc distinctpcsa div dle_dst dlog1 dlog10
  double dpow dround ds_cpc_estimate ds_cpc_estimate_bounds ds_cpc_sketch ds_cpc_sketch_and_estimate
  ds_cpc_stringify ds_cpc_union ds_cpc_union_f ds_freq_frequent_items ds_freq_sketch ds_freq_union ds_hll_estimate
  ds_hll_estimate_bounds ds_hll_estimate_bounds_as_string ds_hll_sketch ds_hll_sketch_and_estimate
  ds_hll_stringify ds_hll_union ds_hll_union_f ds_kll_cdf ds_kll_cdf_as_string ds_kll_n ds_kll_pmf
  ds_kll_pmf_as_string ds_kll_quantile ds_kll_quantiles ds_kll_quantiles_as_string ds_kll_rank ds_kll_sketch
  ds_kll_stringify ds_kll_union ds_quantile_doubles_cdf ds_quantile_doubles_k ds_quantile_doubles_n
  ds_quantile_doubles_pmf ds_quantile_doubles_quantile ds_quantile_doubles_quantiles ds_quantile_doubles_sketch
  ds_quantile_doubles_stringify ds_quantile_doubles_union ds_quantile_strings_cdf ds_quantile_strings_k
  ds_quantile_strings_n ds_quantile_strings_pmf ds_quantile_strings_quantile ds_quantile_strings_quantiles
  ds_quantile_strings_sketch ds_quantile_strings_stringify ds_quantile_strings_union ds_theta_estimate
  ds_theta_exclude ds_theta_intersect ds_theta_intersect_f ds_theta_sketch ds_theta_sketch_and_estimate
  ds_theta_union ds_theta_union_f ds_tuple_arrayofdouble_estimate ds_tuple_arrayofdouble_estimate_bounds
  ds_tuple_arrayofdouble_means ds_tuple_arrayofdouble_n_retained ds_tuple_arrayofdouble_quantiles_sketch
  ds_tuple_arrayofdouble_sketch ds_tuple_arrayofdouble_ttest ds_tuple_arrayofdouble_union
  ds_tuple_arrayofdouble_values ds_tuple_arrayofdouble_variances ds_tuple_doublesummary_estimate
  ds_tuple_doublesummary_percentile ds_tuple_doublesummary_sketch ds_tuple_doublesummary_union dsqrt dtrunc e
  effective_user element_at elt encode endswith enforce_constraint engine_id engine_name engine_url equal_null
  every exception_in_vertex_udaf exception_in_vertex_udf exists exp explode explode_outer expm1 extract
  extract_union factorial field filter find_in_set first first_value flatten float floor floor_day floor_hour
  floor_minute floor_month floor_quarter floor_second floor_week floor_year fmod fnv_hash forall format_number
  format_string fpow from_csv from_json from_timestamp from_unixtime from_utc_timestamp get get_json_object getbit
  greatest group_concat grouping grouping_id hash hex histogram histogram_numeric hll_sketch_agg
  hll_sketch_estimate hll_union hll_union_agg hour hours_add hours_sub hypot iceberg_bucket iceberg_day
  iceberg_hour iceberg_month iceberg_truncate iceberg_year iceberg_zorder if ifnull ilike in in_bloom_filter index
  initcap initcap_ascii initcap_utf8 inline inline_outer input_file_block_length input_file_block_start
  input_file_name instr int int_months_between internal_interval iregexp is_inf is_nan is_not_distinct_from
  isfalse isnan isnotfalse isnotnull isnottrue isnull istrue jaro_distance jaro_dst jaro_sim jaro_similarity
  jaro_winkler_distance jaro_winkler_similarity json_array_length json_object_keys json_read json_tuple jw_dst
  jw_sim kurtosis kyuubi_version lag last last_day last_value lcase lcase_ascii lcase_utf8 le_dst lead least left
  len length levenshtein like likeall likeany ln localtimestamp locate log log10 log1p log2 logged_in_user lower
  lower_ascii lower_utf8 lpad ltrim luhn_check madlib_decode_vector madlib_encode_vector madlib_print_vector
  madlib_vector madlib_vector_get make_date make_dt_interval make_interval make_timestamp make_timestamp_ltz
  make_timestamp_ntz make_ym_interval map map_concat map_contains_key map_entries map_filter map_from_arrays
  map_from_entries map_keys map_values map_zip_with mask mask_first_n mask_hash mask_last_n mask_show_first_n
  mask_show_last_n max max_bigint max_by max_int max_smallint max_tinyint md5 mean median microseconds_add
  microseconds_sub mid millisecond milliseconds_add milliseconds_sub min min_bigint min_by min_int min_smallint
  min_tinyint minute minutes_add minutes_sub mod mode monotonically_increasing_id month monthname months_add
  months_between months_sub murmur_hash named_struct nanoseconds_add nanoseconds_sub nanvl ndv
  ndv_compute_bit_vector ndv_no_finalize negative next_day ngrams nonnullvalue noop noopstreaming noopwithmap
  noopwithmapstreaming not now nth_value ntile nullif nullifzero nullvalue nvl nvl2 octet_length or overlay
  parse_json parse_url parse_url_tuple percent_rank percentile percentile_approx percentile_cont percentile_disc
  pi pid pmod posexplode posexplode_outer position positive pow power precision prettyprint_bytes printf quarter
  quote quotient radians raise_error rand randn random range rank reduce regexp regexp_count regexp_escape
  regexp_extract regexp_extract_all regexp_instr regexp_like regexp_match_count regexp_replace regexp_substr
  regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy repeat replace
  replicate_rows restrict_information_schema reverse right rint rlike rotateleft rotateright round row_number rpad
  rtrim sample sampled_ndv scale schema_of_csv schema_of_json sec second seconds_add seconds_sub sentences
  sequence session_user session_window setbit sha sha1 sha2 shiftleft shiftright shiftrightunsigned shuffle sign
  signum sin sinh size skewness sleep slice smallint some sort_array sort_array_by soundex space
  spark_partition_id split split_map_privs split_part sq_count_check sql_keywords sqrt st_aggr_convexhull
  st_aggr_union st_area st_asbinary st_asgeojson st_asjson st_asshape st_astext st_bin st_binenvelope st_boundary
  st_buffer st_centroid st_contains st_convexhull st_coorddim st_crosses st_difference st_dimension st_disjoint
  st_distance st_endpoint st_envelope st_envintersects st_equals st_exteriorring st_geodesiclengthwgs84
  st_geomcollection st_geometryn st_geometrytype st_geomfromgeojson st_geomfromjson st_geomfromshape
  st_geomfromtext st_geomfromwkb st_interiorringn st_intersection st_intersects st_is3d st_isclosed st_isempty
  st_ismeasured st_isring st_issimple st_length st_linefromwkb st_linestring st_m st_maxm st_maxx st_maxy st_maxz
  st_minm st_minx st_miny st_minz st_mlinefromwkb st_mpointfromwkb st_mpolyfromwkb st_multilinestring
  st_multipoint st_multipolygon st_numgeometries st_numinteriorring st_numpoints st_overlaps st_point
  st_pointfromwkb st_pointn st_pointz st_polyfromwkb st_polygon st_relate st_setsrid st_srid st_startpoint
  st_symmetricdiff st_touches st_union st_within st_x st_y st_z stack startswith std stddev stddev_pop stddev_samp
  str_to_map string strleft strright struct subdate substr substring substring_index sum sum_init_zero
  surrogate_key system_user tan tanh timeofday timestamp timestamp_cmp timestamp_micros timestamp_millis
  timestamp_seconds tinyint to_binary to_char to_csv to_date to_epoch_milli to_json to_number to_timestamp
  to_timestamp_ltz to_timestamp_ntz to_unix_timestamp to_utc_timestamp to_varchar toarray tomap tostruct transform
  transform_keys transform_values translate trim trunc truncate try_add try_aes_decrypt try_avg try_divide
  try_element_at try_multiply try_subtract try_sum try_to_binary try_to_number try_to_timestamp try_variant_get
  tumbling_window typeof ucase ucase_ascii ucase_utf8 udf_abs udf_lower udf_pi udftoboolean udftobyte udftodouble
  udftofloat udftointeger udftolong udftoshort unbase64 unhex unix_date unix_micros unix_micros_to_utc_timestamp
  unix_millis unix_seconds unix_timestamp upper upper_ascii upper_utf8 url_decode url_encode user utc_timestamp
  utc_to_unix_micros utf8_btrim utf8_length utf8_ltrim utf8_reverse utf8_rtrim utf8_substr utf8_substring
  utf8_trim uuid validate_acid_sort_order var_pop var_samp variance variance_pop variance_samp variant_get version
  week weekday weekofyear weeks_add weeks_sub when width_bucket window window_time windowingtablefunction xpath
  xpath_boolean xpath_double xpath_float xpath_int xpath_long xpath_number xpath_short xpath_string xxhash64 year
  years_add years_sub zeroifnull zip_with | || ~
`
    .trim()
    .split(/\s+/),
);
