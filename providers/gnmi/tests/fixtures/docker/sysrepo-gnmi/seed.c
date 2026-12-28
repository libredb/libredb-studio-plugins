/* Loads the fixture's running and operational data and stays, since sysrepo drops operational data with its connection. */
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include <libyang/libyang.h>
#include <sysrepo.h>

static int keep(sr_session_ctx_t *session, uint32_t id, const char *module, const char *xpath, sr_event_t event,
                uint32_t request, void *data) {
  (void)session; (void)id; (void)module; (void)xpath; (void)event; (void)request; (void)data;
  return SR_ERR_OK;
}

static void load(sr_conn_ctx_t *connection, sr_session_ctx_t *session, sr_datastore_t datastore, const char *file) {
  struct lyd_node *tree = NULL;
  const struct ly_ctx *context = sr_acquire_context(connection);
  if (lyd_parse_data_path(context, file, LYD_JSON, LYD_PARSE_ONLY | LYD_PARSE_STRICT, 0, &tree)) {
    fprintf(stderr, "%s: %s\n", file, ly_last_logmsg());
    exit(1);
  }
  sr_session_switch_ds(session, datastore);
  int code = sr_edit_batch(session, tree, "merge");
  if (!code) code = sr_apply_changes(session, 120000);
  lyd_free_all(tree);
  sr_release_context(connection);
  if (code) {
    fprintf(stderr, "%s: %s\n", file, sr_strerror(code));
    exit(1);
  }
}

int main(void) {
  sr_conn_ctx_t *connection;
  sr_session_ctx_t *session;
  sr_subscription_ctx_t *subscription = NULL;
  const char *modules[] = {"openconfig-interfaces", "libredb-gnmi-fixture"};
  sr_log_stderr(SR_LL_WRN);
  if (sr_connect(0, &connection) || sr_session_start(connection, SR_DS_RUNNING, &session)) return 1;
  load(connection, session, SR_DS_RUNNING, "/fixture/running.json");
  /* Running data shows in the operational datastore only where someone subscribes to it. */
  for (int i = 0; i < 2; i++)
    if (sr_module_change_subscribe(session, modules[i], NULL, keep, NULL, 0, SR_SUBSCR_DONE_ONLY, &subscription)) return 1;
  load(connection, session, SR_DS_OPERATIONAL, "/fixture/operational.json");
  FILE *ready = fopen("/fixture/.ready", "w");
  if (!ready) return 1;
  fclose(ready);
  for (;;) pause();
}
