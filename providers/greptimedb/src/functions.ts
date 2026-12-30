/**
 * The names that may stand in front of a bracket on a read-only connection. Nobody can install a function on the server,
 * so one list holds for every connection: the names 1.3.0 and 1.3.3 have, each looked at for what it does, and with
 * them `purge_table` and `discard_unflushed_data`, which neither has and which would act. A newer server may have more,
 * and those are refused until they are looked at.
 */
const namesOf = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

/**
 * The functions that do more than read. Most act on tables and regions; the last three send values to a service outside
 * of the server where an operator switched them on.
 */
export const EFFECTS = namesOf(`
  flush_table compact_table build_index build_series_index flush_region compact_region gc_regions gc_table
  flush_flow migrate_region reconcile_catalog reconcile_database reconcile_table discard_unflushed_data purge_table
  ai_match ai_choose ai_score
`);

/** The functions that read, those of a window among them. */
export const READS = namesOf(`
  abs acos acosh any_match any_value approx_distinct approx_median approx_percentile_cont
  approx_percentile_cont_with_weight array_add array_agg array_any_match array_any_value array_append array_cat
  array_compact array_concat array_contains array_dims array_distance array_distinct array_element array_empty
  array_except array_extract array_filter array_has array_has_all array_has_any array_indexof array_intersect
  array_join array_length array_lower array_max array_min array_ndims array_normalize array_pop_back array_pop_front
  array_position array_positions array_prepend array_product array_push_back array_push_front array_remove
  array_remove_all array_remove_n array_repeat array_replace array_replace_all array_replace_n array_resize
  array_reverse array_scale array_slice array_sort array_subtract array_sum array_to_string array_transform
  array_union array_upper arrays_overlap arrays_zip arrow_cast arrow_field arrow_metadata arrow_typeof ascii asin
  asinh atan atan2 atanh avg avg_calc avg_merge avg_state bit_and bit_length bit_or bit_xor bool_and bool_or btrim
  build cardinality cast_to_type cbrt ceil ceiling char_length character_length chr clamp clamp_max clamp_min
  coalesce col_description concat concat_ws connection_id contains corr cos cosh cosine_distance cot count
  count_hash covar covar_pop covar_samp cume_dist current_database current_date current_schema current_schemas
  current_time current_timestamp current_user database date_add date_bin date_format date_part date_sub date_trunc
  datepart datetrunc decode decode_primary_key degrees dense_rank digest dot_product element_at elt empty encode
  ends_with exp factorial field find_in_set first_value flatten floor format format_type from_unixtime gcd
  generate_series geo_path geohash geohash_neighbours get_field greatest grouping h3_cell_base h3_cell_center_child
  h3_cell_center_latlng h3_cell_is_pentagon h3_cell_parent h3_cell_resolution h3_cell_to_child_pos
  h3_cell_to_children h3_cell_to_children_size h3_cell_to_string h3_cells_contains h3_child_pos_to_cell
  h3_distance_degree h3_distance_sphere_km h3_grid_disk h3_grid_disk_distances h3_grid_distance h3_grid_path_cells
  h3_latlng_to_cell h3_latlng_to_cell_string h3_string_to_cell has_any_column_privilege has_database_privilege
  has_schema_privilege has_table_privilege hll hll_count hll_merge if ifnull inet_ntoa initcap inner_product insert
  instr ipv4_in_range ipv4_num_to_string ipv4_string_to_num ipv4_to_cidr ipv6_in_range ipv6_num_to_string
  ipv6_string_to_num ipv6_to_cidr isnan isnull iszero json_encode_path json_get json_get_bool json_get_float
  json_get_int json_get_object json_get_string json_is_array json_is_bool json_is_float json_is_int json_is_null
  json_is_object json_is_string json_object json_object_keys json_path_exists json_path_match json_to_string lag
  last_value lcase lcm lead least left length levenshtein list_any_match list_append list_cat list_concat
  list_contains list_dims list_distance list_distinct list_element list_except list_extract list_filter list_has
  list_has_all list_has_any list_indexof list_intersect list_length list_ndims list_normalize list_pop_back
  list_pop_front list_position list_positions list_prepend list_push_back list_push_front list_remove
  list_remove_all list_remove_n list_repeat list_replace list_replace_all list_replace_n list_resize list_reverse
  list_slice list_sort list_sum list_to_string list_transform list_union ln locate log log10 log2 lower lpad ltrim
  make_array make_date make_list make_time map map_entries map_extract map_keys map_values matches matches_term max
  md5 mean median mid min mod named_struct nanvl now nth_value ntile nullif nvl nvl2 obj_description octet_length
  overlay parse_json parse_vec percent_rank percentile_cont pg_backend_pid pg_get_expr pg_get_userbyid
  pg_my_temp_schema pg_table_is_visible pi position pow power procedure_state prom_max prom_min quantile_cont
  radians rand random range range_fn rank rate read_preference regexp_count regexp_extract regexp_instr regexp_like
  regexp_match regexp_replace regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope regr_sxx regr_sxy
  regr_syy repeat replace reverse right round row row_number rpad rtrim s2_cell_level s2_cell_parent
  s2_cell_to_token s2_latlng_to_cell schema session_user sha224 sha256 sha384 sha512 shobj_description signum sin
  sinh space split_part sqrt st_area st_contains st_distance st_distance_sphere_m st_intersects st_within
  starts_with std stddev stddev_pop stddev_pop_calc stddev_pop_merge stddev_pop_state stddev_samp string_agg
  string_to_array string_to_list strpos struct substr substr_index substring substring_index sum system_user tan
  tanh timezone to_char to_date to_hex to_local_time to_time to_timestamp to_timestamp_micros to_timestamp_millis
  to_timestamp_nanos to_timestamp_seconds to_unixtime today translate trim trunc ucase uddsketch_calc
  uddsketch_merge uddsketch_rank uddsketch_state union_extract union_tag unnest upper user uuid var var_pop
  var_population var_samp var_sample variance vec_add vec_avg vec_cos_distance vec_dim vec_div vec_dot_product
  vec_elem_avg vec_elem_product vec_elem_sum vec_kth_elem vec_l2sq_distance vec_mul vec_norm vec_product
  vec_scalar_add vec_scalar_mul vec_sub vec_subvector vec_sum vec_to_string version with_metadata
  wkt_point_from_latlng
`);

/** The words of the language a bracket stands behind, and the types that take a length. None of them is a call. */
export const GRAMMAR_WORDS = namesOf(`
  align all and any array as bernoulli between by case cast char cube decimal distinct else except exists extract fill filter
  from group having in intersect interval is join like limit not numeric offset on or order over partition rollup
  select sets then timestamp try_cast union using values varchar vector when where with within
`);
