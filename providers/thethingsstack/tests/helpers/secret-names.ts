/**
 * Every member of The Things Stack's API definitions, release 3.37.0, that holds a key, a secret, a wrapped key or the
 * label of one, in the definitions' own spelling. Tests set each of them in a server's answers and look for the values.
 */
export const SECRET_MEMBER_NAMES: readonly string[] = [
  "root_keys",
  "root_key_id",
  "app_key",
  "nwk_key",
  "keys",
  "session_keys",
  "session_key_id",
  "f_nwk_s_int_key",
  "s_nwk_s_int_key",
  "nwk_s_enc_key",
  "app_s_key",
  "key",
  "encrypted_key",
  "kek_label",
  "network_server_kek_label",
  "application_server_kek_label",
  "pending_session",
  "pending_session_key_id",
  "queued_join_accept",
  "provisioning_data",
  "claim_authentication_code",
  "lbs_lns_secret",
  "target_cups_key",
  "secret",
  "uplink_token",
  "password",
  "token",
  "api_key",
];
