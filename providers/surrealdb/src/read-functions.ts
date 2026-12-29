/**
 * The server's functions and methods, from the lists of SurrealDB 3.3.5, 4.0.2 and 4.1.5. A function can act on the
 * server or outside it from inside a SELECT, so a read-only connection calls only one that is known here as a read. A
 * name that is on no list, such as one a newer server has, is refused with the rest.
 */

const names = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

/** The functions that read or compute, in lower case. */
export const READ_FUNCTIONS = names(`
api::req::body api::req::max_body api::res::body api::res::header api::res::headers api::res::status api::timeout
array::add array::all array::any array::append array::at array::boolean_and array::boolean_not array::boolean_or
array::boolean_xor array::clump array::combine array::complement array::concat array::difference array::distinct
array::every array::fill array::filter array::filter_index array::find array::find_index array::first array::flatten
array::fold array::group array::includes array::index_of array::insert array::intersect array::is_empty array::join
array::last array::len array::logical_and array::logical_or array::logical_xor array::map array::matches array::max
array::min array::pop array::prepend array::push array::range array::reduce array::remove array::repeat array::reverse
array::sequence array::shuffle array::slice array::some array::sort array::sort::asc array::sort::desc
array::sort_lexical array::sort_natural array::sort_natural_lexical array::swap array::transpose array::union
array::windows bytes::len count crypto::argon2::compare crypto::argon2::generate crypto::bcrypt::compare
crypto::bcrypt::generate crypto::blake3 crypto::joaat crypto::md5 crypto::pbkdf2::compare crypto::pbkdf2::generate
crypto::scrypt::compare crypto::scrypt::generate crypto::sha1 crypto::sha256 crypto::sha512 duration::days
duration::from_days duration::from_hours duration::from_micros duration::from_millis duration::from_mins
duration::from_nanos duration::from_secs duration::from_weeks duration::hours duration::micros duration::millis
duration::mins duration::nanos duration::secs duration::weeks duration::years encoding::base64::decode
encoding::base64::encode encoding::cbor::decode encoding::cbor::encode encoding::json::decode encoding::json::encode
enum::cast enum::max enum::min enum::rank enum::values file::bucket file::exists file::get file::head file::key
file::list geo::area geo::bearing geo::centroid geo::distance geo::hash::decode geo::hash::encode geo::hull
geo::is_valid interval::days interval::hours interval::justify_days interval::justify_hours interval::justify_interval
interval::make interval::micros interval::mins interval::months interval::secs interval::years math::abs math::acos
math::acot math::asin math::atan math::bottom math::ceil math::clamp math::cos math::cot math::deg2rad math::fixed
math::floor math::interquartile math::lerp math::lerpangle math::ln math::log math::log10 math::log2 math::max
math::mean math::median math::midhinge math::min math::mode math::nearestrank math::percentile math::pow math::product
math::rad2deg math::round math::sign math::sin math::spread math::sqrt math::stddev math::sum math::tan math::top
math::trimean math::variance meta::id meta::tb not object::entries object::extend object::from_entries
object::is_empty object::keys object::len object::remove object::values parse::email::host parse::email::user
parse::url::domain parse::url::fragment parse::url::host parse::url::path parse::url::port parse::url::query
parse::url::scheme rand rand::bool rand::duration rand::enum rand::float rand::id rand::int rand::string rand::time
rand::ulid rand::uuid rand::uuid::v4 rand::uuid::v7 record::exists record::id record::is_edge record::table record::tb
schema::table::exists search::analyze search::highlight search::linear search::offsets search::rrf search::score
sequence::currval sequence::lastval session::ac session::db session::id session::ip session::ns session::origin
session::rd session::token set::add set::all set::any set::at set::complement set::contains set::difference
set::filter set::find set::first set::flatten set::fold set::intersect set::is_empty set::join set::last set::len
set::map set::max set::min set::reduce set::remove set::slice set::union string::capitalize string::collation_key
string::collation_max string::collation_min string::concat string::contains string::distance::damerau_levenshtein
string::distance::hamming string::distance::levenshtein string::distance::normalized_damerau_levenshtein
string::distance::normalized_levenshtein string::distance::osa string::ends_with string::html::encode
string::html::sanitize string::is_alpha string::is_alphanum string::is_ascii string::is_datetime string::is_domain
string::is_email string::is_hexadecimal string::is_ip string::is_ipv4 string::is_ipv6 string::is_latitude
string::is_longitude string::is_numeric string::is_record string::is_semver string::is_ulid string::is_url
string::is_uuid string::join string::len string::lowercase string::matches string::repeat string::replace
string::reverse string::semver::compare string::semver::inc::major string::semver::inc::minor
string::semver::inc::patch string::semver::major string::semver::minor string::semver::patch
string::semver::set::major string::semver::set::minor string::semver::set::patch string::similarity::fuzzy
string::similarity::jaro string::similarity::jaro_winkler string::similarity::smithwaterman
string::similarity::sorensen_dice string::slice string::slug string::split string::starts_with string::trim
string::uppercase string::words time::age time::ceil time::day time::epoch time::extract time::floor time::format
time::from_micros time::from_millis time::from_nanos time::from_secs time::from_ulid time::from_unix time::from_uuid
time::group time::hour time::is_leap_year time::make_date time::make_time time::make_timestamp time::max time::micros
time::millis time::min time::minute time::month time::nano time::now time::round time::second time::set_day
time::set_hour time::set_minute time::set_month time::set_nanosecond time::set_second time::set_year time::timezone
time::trunc time::unix time::wday time::week time::yday time::year type::array type::bool type::bytes type::date
type::datetime type::decimal type::duration type::f16 type::f32 type::file type::float type::geometry type::i16
type::i32 type::i8 type::int type::interval type::is_array type::is_bool type::is_bytes type::is_collection
type::is_date type::is_datetime type::is_decimal type::is_duration type::is_f16 type::is_f32 type::is_float
type::is_geometry type::is_i16 type::is_i32 type::is_i8 type::is_int type::is_interval type::is_line
type::is_multiline type::is_multipoint type::is_multipolygon type::is_none type::is_null type::is_number
type::is_object type::is_point type::is_polygon type::is_range type::is_record type::is_set type::is_string
type::is_time type::is_timestamp type::is_u16 type::is_u32 type::is_u64 type::is_u8 type::is_uuid type::number
type::of type::point type::range type::record type::set type::string type::string_lossy type::table type::time
type::timestamp type::u16 type::u32 type::u64 type::u8 type::uuid value::chain value::diff value::expect value::patch
vector::add vector::angle vector::cross vector::distance::chebyshev vector::distance::cosine
vector::distance::euclidean vector::distance::hamming vector::distance::knn vector::distance::mahalanobis
vector::distance::manhattan vector::distance::minkowski vector::divide vector::dot vector::magnitude vector::multiply
vector::normalize vector::project vector::scale vector::similarity::cosine vector::similarity::jaccard
vector::similarity::pearson vector::similarity::spearman vector::subtract vector::sum
`);

/** The methods that read or compute, in lower case. */
export const READ_METHODS = names(`
abs acos acot add age all any append area asin at atan bearing boolean_and boolean_not boolean_or boolean_xor bucket
capitalize ceil centroid chain clump combine complement concat contains cos cot day days deg2rad diff difference
distance distance_damerau_levenshtein distance_hamming distance_levenshtein distance_normalized_damerau_levenshtein
distance_normalized_levenshtein distinct ends_with entries every exists expect extend extract fill filter filter_index
find find_index first flatten floor fold format get group hash_decode hash_encode head hour hours html_encode
html_sanitize id includes index_of insert intersect is_alpha is_alphanum is_array is_ascii is_bool is_bytes
is_collection is_date is_datetime is_decimal is_domain is_duration is_edge is_email is_empty is_float is_geometry
is_hexadecimal is_int is_interval is_ip is_ipv4 is_ipv6 is_latitude is_leap_year is_line is_longitude is_multiline
is_multipoint is_multipolygon is_none is_null is_number is_numeric is_object is_point is_polygon is_range is_record
is_semver is_set is_string is_time is_timestamp is_ulid is_url is_uuid is_valid join justify_days justify_hours
justify_interval key keys last len list ln log log10 log2 logical_and logical_or logical_xor lowercase map matches max
micros millis min mins minute month months nano nanos patch pop prepend push rad2deg reduce remove repeat replace
reverse round second secs semver_compare semver_inc_major semver_inc_minor semver_inc_patch semver_major semver_minor
semver_patch semver_set_major semver_set_minor semver_set_patch set_day set_hour set_minute set_month set_nanosecond
set_second set_year shuffle sign similarity_fuzzy similarity_jaro similarity_jaro_winkler similarity_smithwaterman
similarity_sorensen_dice sin slice slug some sort sort_asc sort_desc sort_lexical sort_natural sort_natural_lexical
split starts_with swap table tan tb to_array to_bool to_bytes to_date to_datetime to_decimal to_duration to_float
to_geometry to_int to_interval to_number to_point to_range to_record to_set to_string to_string_lossy to_time
to_timestamp to_uuid transpose trim trunc type_of union unix uppercase values vector_add vector_angle vector_cross
vector_distance_chebyshev vector_distance_cosine vector_distance_euclidean vector_distance_hamming
vector_distance_mahalanobis vector_distance_manhattan vector_distance_minkowski vector_divide vector_dot
vector_magnitude vector_multiply vector_normalize vector_project vector_scale vector_similarity_cosine
vector_similarity_jaccard vector_similarity_pearson vector_similarity_spearman vector_subtract vector_sum wday week
weeks windows words yday year years
`);

/**
 * The functions that write, reach outside the database or read a text as SurrealQL, which this package cannot read with
 * them. The confirmation asks before one of them runs.
 */
export const EFFECT_FUNCTIONS = names(`
api::invoke eval::gql eval::surql file::copy file::copy_if_not_exists file::delete file::presign_get file::presign_put
file::put file::put_if_not_exists file::rename file::rename_if_not_exists http::delete http::get http::head
http::patch http::post http::put sequence::nextval sleep type::field type::fields
`);

/** The methods among them: those of a file. */
export const EFFECT_METHODS = names(`
copy copy_if_not_exists delete presign_get presign_put put put_if_not_exists rename rename_if_not_exists
`);

/** The first word of a path that names no function of the server: what somebody defined or installed there. */
export const DEFINED_PATHS: ReadonlySet<string> = new Set(["fn", "mod", "ext", "silo", "ml"]);
