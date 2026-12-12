/*
 * tgd — tinkerglass launcher, supervisor and installer (one small binary).
 *
 *   tgd boot                  init service at power-on: no-op unless armed
 *   tgd start [--detach]      start a session now (init service or ADB shell)
 *   tgd stop                  stop the session, stock UI back
 *   tgd status                JSON
 *   tgd log [-n N]            the ring log
 *   tgd commit <stage> [--ram]  install the staged version (atomic swap); --ram:
 *                             into a tmpfs over /vendor/tinkerglass (until reboot)
 *   tgd finalize              delete the idle versions other than current
 *   tgd rollback              swap back to the one other version
 *   tgd uninstall [--purge]   remove everything we installed
 *   tgd leave-ram             end a RAM try now (as a restart would)
 *   tgd arm | disarm          boot start on/off (plants/removes the /cache trigger)
 *   tgd safe on|off           kill switch: no sessions at all while on
 *   tgd config get <mod>      a mod's settings, defaults filled in
 *   tgd config set <mod> k=v… change some (checked against the schema, merged, atomic); says
 *                             whether a changed one needs a UI reload
 *   tgd journal <text>        add a line to the log (host actions)
 *
 * Every command prints one JSON object on stdout. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef TG_HOST
#include <dlfcn.h>
#include <sys/system_properties.h>
#endif

#include "tgd.h"
#include "boot.h"
#include "tinkerglass-control.pb.h"

static void j_str(const char *k, const char *v) { printf(",\"%s\":", k); tgc_json_str(stdout, v); }
static void j_opt(const char *k, const char *v) { j_str(k, v[0] ? v : NULL); }   /* "" is null */
static void j_bool(const char *k, int v) { printf(",\"%s\":%s", k, v ? "true" : "false"); }
static void j_tri(const char *k, int has, int v) { printf(",\"%s\":%s", k, !has ? "null" : v ? "true" : "false"); }

static void status_json(const tinkerglass_control_v1_TgdStatus *st) {
    printf("{\"ok\":true");
    j_str("tgd", st->tgd);
    j_bool("installed", st->installed);
    if (st->installed) {
        j_str("version", st->version);
        j_str("dir", st->dir);
        printf(",\"mods\":[");
        for (pb_size_t i = 0; i < st->mods_count; i++) {
            printf("%s{\"id\":", i ? "," : "");
            tgc_json_str(stdout, st->mods[i].id);
            j_str("version", st->mods[i].version);
            j_str("kind", st->mods[i].kind == tinkerglass_control_v1_ModKind_MOD_KIND_CORE ? "core" : "mod");
            printf("}");
        }
        printf("]");
    } else if (st->index_error[0]) {
        j_str("index_error", st->index_error);
    }
    j_opt("tree", st->tree);
    j_bool("ram", st->ram);
    printf(",\"other_versions\":[");
    for (pb_size_t i = 0; i < st->other_versions_count; i++) {
        if (i) putchar(',');
        tgc_json_str(stdout, st->other_versions[i]);
    }
    printf("]");
    j_bool("boot_start_installed", st->boot_start_installed);
    j_tri("boot_trigger", st->has_boot_trigger, st->boot_trigger);
    j_bool("armed", st->armed);
    j_bool("disabled", st->disabled);
    printf(",\"attempts\":%u,\"attempts_max\":%u", (unsigned)st->attempts, (unsigned)st->attempts_max);
    printf(",\"usb\":{\"enabled\":%s,\"active\":%s}", st->usb.enabled ? "true" : "false", st->usb.active ? "true" : "false");
    printf(",\"build\":{\"current\":");
    tgc_json_str(stdout, st->build.current);
    j_opt("installed", st->build.installed);
    printf("}");
    j_opt("last_boot", st->last_boot);
    j_opt("last_crash", st->last_crash);
    if (st->has_battery)
        printf(",\"battery\":{\"soc\":%u,\"charging\":%s,\"temp_c10\":%d}", (unsigned)st->battery.soc,
               st->battery.charging ? "true" : "false", (int)st->battery.temp_c10);
    else
        printf(",\"battery\":null");
    printf(",\"session\":{\"running\":%s", st->session.running ? "true" : "false");
    char line[256] = "";
    const tinkerglass_control_v1_SessionInfo *si = &st->session.info;
    if (st->session.has_info)
        snprintf(line, sizeof line, TGC_SESSION_FMT, tgd_session_mode(si->mode), (int)si->tgd_pid, (int)si->ui_pid,
                 (long long)si->started_ms, si->healthy, si->dir);
    j_opt("info", line);
    const tinkerglass_control_v1_LoaderHealth *h = &st->session.health;
    line[0] = 0;
    if (st->session.has_health)
        snprintf(line, sizeof line, TGC_HEALTH_FMT, (int)h->pid, (int)h->loaded, (int)h->expected, (long)h->frames,
                 (int)h->seconds);
    j_opt("health", line);
    printf("}");
    j_str("stock_ui", st->stock_ui);
    j_tri("vendor_ro", st->has_vendor_ro, st->vendor_ro);
    printf("}\n");
}

static int cmd_status(void) {
    static tinkerglass_control_v1_TgdStatus st;
    tgd_status_fill(&st);
    status_json(&st);
    return 0;
}

/* ---- log ------------------------------------------------------------------ */

static int cmd_log(int lines) {
    char p[TGC_PATH_MAX], p1[TGC_PATH_MAX];
    PJ(p, TG_PATH_LOG, TG_FILE_LOG);
    snprintf(p1, sizeof p1, "%s.1", p);
    /* concatenate old + current, print the last `lines` lines */
    size_t cap = 2 * TG_LIMIT_LOG_BYTES + 4096, len = 0;
    char *buf = malloc(cap + 1);
    if (!buf) return tgd_fail("out of memory");
    const char *files[2] = { p1, p };
    for (int i = 0; i < 2; i++) {
        long r = tgc_read(files[i], buf + len, cap - len + 1);
        if (r > 0) len += (size_t)r;
    }
    /* a power cut during a write leaves NUL bytes in the file (ext4 fills the gap with
     * zeros); drop them so the rest of the log still prints */
    size_t k = 0;
    for (size_t i = 0; i < len; i++) if (buf[i]) buf[k++] = buf[i];
    len = k;
    buf[len] = 0;
    size_t start = len;
    int seen = 0;
    while (start > 0) {
        if (buf[start - 1] == '\n' && start != len && ++seen >= lines) break;
        start--;
    }
    fputs("{\"ok\":true,\"log\":", stdout);
    tgc_json_str(stdout, buf + start);
    fputs("}\n", stdout);
    free(buf);
    return 0;
}

/* ---- small state commands ------------------------------------------------- */

static int ok(void) { fputs("{\"ok\":true}\n", stdout); return 0; }

/* ---- settings: the same writer as the settings app and core.link (tgc_cfg_*) --------------- */

static void print_config(const char *mod) {
    tgc_cfg_field f[32];
    int n = tgc_cfg_fields(mod, f, 32);
    fputs("\"config\":{", stdout);
    for (int i = 0; i < n; i++) {
        char v[TGC_CFG_VALUE];
        if (tgc_cfg_get(mod, f[i].key, v, sizeof v) < 0) v[0] = 0;
        if (i) putchar(',');
        tgc_json_str(stdout, f[i].key);
        putchar(':');
        tgc_json_str(stdout, v);
    }
    putchar('}');
}

/* tgd config get <mod> | set <mod> key=value ... */
static int cmd_config(int argc, char **argv) {
    if (argc < 4 || !tgc_valid_token(argv[3], 63)) return tgd_fail("usage: tgd config get <mod> | set <mod> key=value ...");
    const char *mod = argv[3];
    int reload = 0;
    if (!strcmp(argv[2], "set")) {
        enum { MAXK = 32 };
        const char *keys[MAXK], *vals[MAXK];
        static char kv[MAXK][TGC_CFG_KEY + TGC_CFG_VALUE];
        int n = 0;
        for (int i = 4; i < argc && n < MAXK; i++, n++) {
            snprintf(kv[n], sizeof kv[n], "%s", argv[i]);
            char *eq = strchr(kv[n], '=');
            if (!eq || eq == kv[n]) return tgd_fail("expected key=value, got \"%s\"", argv[i]);
            *eq = 0;
            keys[n] = kv[n];
            vals[n] = eq + 1;
        }
        char bad[TGC_CFG_KEY];
        if (tgc_cfg_set(mod, n, keys, vals, &reload, bad, sizeof bad) < 0)
            return bad[0] ? tgd_fail("%s has no setting \"%s\"", mod, bad) : tgd_fail("cannot save the settings of %s: %s", mod, strerror(errno));
        tgc_log('I', "tgd", "settings of %s changed (%d key%s)%s", mod, n, n == 1 ? "" : "s", reload ? ", reload needed" : "");
    } else if (strcmp(argv[2], "get")) {
        return tgd_fail("usage: tgd config get <mod> | set <mod> key=value ...");
    }
    printf("{\"ok\":true,\"mod\":");
    tgc_json_str(stdout, mod);
    printf(",\"reload\":%s,", reload ? "true" : "false");
    print_config(mod);
    fputs("}\n", stdout);
    return 0;
}

int tgd_arm(int on, char *err, size_t n) {
    char p[TGC_PATH_MAX];
    PJ(p, TG_PATH_STATE, TG_FILE_ARMED);
    if (!on) {
        int marker_error = unlink(p) < 0 && errno != ENOENT ? errno : 0;
        int cache_error = boot_trigger_remove() < 0;
        if (marker_error) {
            snprintf(err, n, "cannot remove armed marker: %s%s", strerror(marker_error), cache_error ? "; /cache could not be cleaned" : "");
            return -1;
        }
        if (cache_error) { snprintf(err, n, "boot start disarmed, but /cache could not be cleaned"); return -1; }
        tgc_log('I', "tgd", "boot start disarmed");
        return 0;
    }
    if (tgd_is_ram()) { snprintf(err, n, "boot start needs a real install, not a RAM one"); return -1; }
    char rc[TGC_PATH_MAX];
    P(rc, TG_PATH_BOOT_RC);
    if (!tgc_exists(rc)) { snprintf(err, n, "boot start is not installed (%s is missing): reinstall", TG_PATH_BOOT_RC); return -1; }
    char d[TGC_PATH_MAX];
    PJ(d, TG_PATH_STATE, TG_FILE_DISABLED);
    if (tgc_exists(d)) { snprintf(err, n, "the kill switch is on (tgd safe off first)"); return -1; }
    char a[TGC_PATH_MAX];
    PJ(a, TG_PATH_STATE, TG_FILE_ATTEMPTS);
    if (tgc_write_long(a, 0) < 0 || tgc_write_str(p, "armed\n") < 0) {
        snprintf(err, n, "cannot write state: %s", strerror(errno));
        return -1;
    }
    int planted = boot_trigger_plant();
    if (planted < 0) {
        if (unlink(p) < 0 && errno != ENOENT) {
            snprintf(err, n, "boot trigger not planted and cannot remove armed marker: %s", strerror(errno));
            return -1;
        }
        if (planted == BOOT_TRIGGER_FOREIGN)
            snprintf(err, n, "DJI has a saved command pending in %s for the next boot; not armed "
                             "(power-cycle once, then arm again)", TG_PATH_CACHE_DIR);
        else
            snprintf(err, n, "armed, but the boot trigger could not be planted (see the log); not armed");
        return -1;
    }
    tgc_log('I', "tgd", "boot start armed");
    return 0;
}

static int cmd_arm(int on) {
    char err[300];
    return tgd_arm(on, err, sizeof err) < 0 ? tgd_fail("%s", err) : ok();
}

static int cmd_safe(int on) {
    char p[TGC_PATH_MAX];
    PJ(p, TG_PATH_STATE, TG_FILE_DISABLED);
    if (on) {
        if (tgc_write_str(p, "disabled\n") < 0) return tgd_fail("cannot write state: %s", strerror(errno));
        /* an armed trigger stays: the next boot proves the handoff and removes
         * it itself, without ever touching the UI */
        tgc_log('I', "tgd", "kill switch on");
    } else {
        unlink(p);
        tgc_log('I', "tgd", "kill switch off");
        PJ(p, TG_PATH_STATE, TG_FILE_ARMED);
        if (tgc_exists(p) && !boot_trigger_present() && boot_trigger_plant() < 0)
            return tgd_fail("kill switch off, but the boot trigger could not be planted (see the log)");
    }
    return ok();
}

int tgd_stop_to_stock(void) {
    if (tgd_session_stop(TGD_STOP_WAIT_MS) < 0) return -1;
    char st[32];
    plat_service_state(TG_INIT_UI_SERVICE, st, sizeof st);
    if (strcmp(st, "running")) plat_service(TG_INIT_UI_SERVICE, 1);
    return 0;
}

static int cmd_stop(void) {
    return tgd_stop_to_stock() < 0 ? tgd_fail("session did not stop") : ok();
}

/* ---- power: the session reboots or powers off, a shell may not ----------------------------- */

/* Both only ask, 0 when taken; init's shutdown does the rest. init refuses sys.powerctl to the ADB
 * shell's domain, not to the session's. */
int tgd_power_reboot(void) {
    tgc_log('I', "tgd", "rebooting the goggles");
#ifdef TG_HOST
    return 0;
#else
    int rc = __system_property_set("sys.powerctl", "reboot");
    if (rc) tgc_log('E', "tgd", "reboot: sys.powerctl refused: %d", rc);
    return rc;
#endif
}

/* The power button's path: SysMode level 6 tells the power MCU to keep the unit off, then reboots.
 * Never a kernel power-off: the MCU is not told and ignores the button until a 30 s press
 * (measured 2026-12-01). */
int tgd_power_off(void) {
    tgc_log('I', "tgd", "powering the goggles off");
#ifdef TG_HOST
    return 0;
#else
    void *lib = dlopen("libsysmode_util.so", RTLD_NOW);
    if (!lib) { tgc_log('E', "tgd", "power off: %s", dlerror()); return -1; }
    int (*create)(void **, unsigned) = (int (*)(void **, unsigned))dlsym(lib, "sysmode_create_lpc_client_handle");
    int (*set_level)(void *, unsigned, int) = (int (*)(void *, unsigned, int))dlsym(lib, "sysmode_set_system_power_level");
    void *h = NULL;
    int rc = create && set_level ? create(&h, 0xff) : -1;   /* 0xff: the id DJI's sysmode_client uses */
    if (!rc) rc = set_level(h, 6, 30000);
    if (rc) tgc_log('E', "tgd", "power off: SysMode refused: %d", rc);
    return rc;
#endif
}

/* tgd power reboot|off: ask the running session (the request file it watches, like stop.req). */
static int cmd_power(const char *what) {
    if (!what || (strcmp(what, "reboot") && strcmp(what, "off"))) return tgd_fail("usage: tgd power reboot|off");
    int off = !strcmp(what, "off");
    if (tgc_power_request(off) == 0) return ok();
    if (errno == ESRCH)
        return tgd_fail("no session runs: the session %s the goggles (init refuses sys.powerctl to this "
                        "shell), so the mods have to be running",
                        off ? "switches off" : "reboots");
    return tgd_fail("cannot ask the session: %s", strerror(errno));
}

static void usage(void) {
    fputs("usage: tgd boot|start [--detach]|stop|status|log [-n N]|commit <stage> [--ram]|\n"
          "           finalize|settle <dir> <install-id> arm|disarm|rollback|revert <from> <install-id> <to>|uninstall [--purge]|leave-ram|arm|disarm|safe on|off|usb [on|off]|\n"
          "           power reboot|off|config get|set <mod> [key=value ...]|journal <text>|version\n",
          stderr);
}

/* Rollback and uninstall may need to remove the very binary running the command.
 * Leave it before changing the install, not by exempting our own PID from pruning. */
static int leave_vendor_image(char **argv) {
    char exe[TGC_PATH_MAX], root[TGC_PATH_MAX], data[TGC_PATH_MAX], run[TGC_PATH_MAX], copy[TGC_PATH_MAX];
    ssize_t len = readlink("/proc/self/exe", exe, sizeof exe);
    if (len < 0 || (size_t)len == sizeof exe) return -1;
    exe[len] = 0;
    P(run, TG_PATH_RUN);
    snprintf(copy, sizeof copy, "%s/tgd.%d", run, (int)getpid());
    if (!strcmp(copy, exe)) return unlink(copy);
    P(root, TG_PATH_VENDOR_ROOT);
    size_t n = strlen(root);
    if (strncmp(exe, root, n) || exe[n] != '/') return 0;
    /* only the dirs the copy needs: uninstall --purge must work past a broken data dir */
    char why[300];
    P(data, TG_PATH_DATA_ROOT);
    if (tree_dir(data, TG_TREE_DATA_MODE, TG_TREE_DATA_LABEL, 1, 0, why, sizeof why) < 0 ||
        tree_dir(run, TG_TREE_DATA_MODE, TG_TREE_DATA_LABEL, 1, 0, why, sizeof why) < 0) {
        tgc_log('E', "tgd", "%s", why);
        return -1;
    }
    if (tgc_copy_file("/proc/self/exe", copy, 0755) < 0) return -1;
    execv(copy, argv);
    unlink(copy);
    return -1;
}

int main(int argc, char **argv) {
    /* Same modes whoever starts us: the ADB shell has umask 000, init 077. */
    umask(022);
    if (argc < 2) { usage(); return 2; }
    const char *c = argv[1];
    int has = 0;
    for (int i = 2; i < argc; i++) has |= !strcmp(argv[i], "--detach") ? 1 : !strcmp(argv[i], "--purge") ? 4 : !strcmp(argv[i], "--ram") ? 8 : 0;

    if (!strcmp(c, "boot")) return cmd_session(1, 0);
    if (!strcmp(c, "start")) return cmd_session(0, has & 1);
    if (!strcmp(c, "stop")) return cmd_stop();
    if (!strcmp(c, "status")) return cmd_status();
    if (!strcmp(c, "log")) {
        int n = 200;
        if (argc >= 4 && !strcmp(argv[2], "-n")) n = atoi(argv[3]);
        return cmd_log(n > 0 ? n : 200);
    }
    if (!strcmp(c, "commit")) {
        if (argc < 3) { usage(); return 2; }
        return cmd_commit(argv[2], has & 8);
    }
    if (!strcmp(c, "finalize") && argc == 2) return cmd_finalize(NULL, NULL, -1);
    if (!strcmp(c, "settle") && argc == 5 && (!strcmp(argv[4], "arm") || !strcmp(argv[4], "disarm")))
        return cmd_finalize(argv[2], argv[3], !strcmp(argv[4], "arm"));
    /* exact operands: a caller of an older syntax must not get an unguarded rollback */
    if ((!strcmp(c, "rollback") && argc == 2) || (!strcmp(c, "revert") && argc == 5) || !strcmp(c, "uninstall")) {
        if (leave_vendor_image(argv) < 0) return tgd_fail("cannot copy tgd out of /vendor to run %s", c);
        if (!strcmp(c, "uninstall")) return cmd_uninstall(has & 4);
        return !strcmp(c, "revert") ? cmd_rollback(argv[2], argv[3], argv[4]) : cmd_rollback(NULL, NULL, NULL);
    }
    if (!strcmp(c, "leave-ram")) return cmd_leave_ram();
    if (!strcmp(c, "arm")) return cmd_arm(1);
    if (!strcmp(c, "disarm")) return cmd_arm(0);
    if (!strcmp(c, "safe") && argc >= 3) return cmd_safe(!strcmp(argv[2], "on"));
    if (!strcmp(c, "usb")) return cmd_usb(argc >= 3 ? argv[2] : NULL);
    if (!strcmp(c, "power")) return cmd_power(argc >= 3 ? argv[2] : NULL);
    if (!strcmp(c, "config")) return cmd_config(argc, argv);
    if (!strcmp(c, "journal") && argc >= 3) {
        char msg[400] = "";
        for (int i = 2; i < argc; i++) {
            strncat(msg, argv[i], sizeof msg - strlen(msg) - 2);
            if (i + 1 < argc) strncat(msg, " ", sizeof msg - strlen(msg) - 1);
        }
        tgc_log('I', "journal", "%s", msg);
        return ok();
    }
    if (!strcmp(c, "version")) { printf("{\"ok\":true,\"tgd\":\"%s\",\"sdk\":\"%s\"}\n", TG_BUILD_VERSION, TG_SDK_VERSION); return 0; }
    usage();
    return 2;
}
